/**
 * The launcher's UI gallery: every reviewable state, rendered and tiled.
 *
 * This photographs the launcher instead of measuring it. It loads the artifact
 * that ships (`src/launcher.html`, over `file://`, so no dev server and no
 * source-map drift), drives it into a named state, and writes one PNG per state.
 * Those PNGs are then tiled into a handful of contact sheets — a sheet being the
 * whole point: the states are only comparable side by side.
 *
 * A pane marked `server` is the exception to `file://`, and it has to be: a
 * self-hosted instance's backup flow is HTTP against its own origin, so it cannot
 * be reached from a page on disk at all. Those panes are shot through the stand-in
 * instance in `scripts/self-host-stub.mjs`, which serves this same artifact and
 * answers the CGI the deployment routes. The copy they draw is the launcher's, so
 * they belong on a sheet like any other.
 *
 * It is a *review* tool with a few explicit invariants in addition to the requested
 * state: those are page-shape checks, not judgements about how a picture looks. The
 * rest of each pane is for a human to review.
 *
 * Dialogs and windows are the exception, because there are now enough of them to lose one. A
 * pane that photographs one says which (`modal:`), which makes the run a walk as well as a
 * contact sheet: the claim is checked against the DOM before the shot, and the run ends with
 * every dialog and every named live region in `launcher-ui/src/App.svelte` — read out of the
 * source, since one only exists in the DOM while it is open — next to the panes that draw it.
 * One that no pane draws is reported, with the reason or without one, and the report is written
 * to `ui-gallery/modal-coverage.md`. It never fails a run: the report is the point, and a
 * missing picture is not a broken launcher.
 *
 * What a pane asserts is a separate question, and `verify` is the answer to it: a pane is a
 * photograph unless it carries one, and those are the claims a picture cannot show (a label
 * column, a height that has to hold, two controls that must not overlap).
 *
 *   npm run gallery                     # every sheet
 *   node scripts/ui-gallery.mjs vault        # only sheets whose id contains "vault"
 *   node scripts/ui-gallery.mjs --artifact=ui-gallery/.build/launcher.html
 *   GALLERY_HEADED=1 npm run gallery    # watch it happen
 *
 * Which build it shoots matters. By default that is `src/launcher.html` — the
 * artifact that actually ships — and this is the reason a sheet can be trusted.
 * But that file is CI-only (see agents.md), so between releases it lags the
 * source: a pane for a feature that has not been released yet will photo the old
 * build and fail its own `expect`. For UI in that state, build a scratch copy
 * (`node scripts/build-launcher.mjs ui-gallery/.build/launcher.html`) and point
 * `--artifact` at it. Pane names are the same either way, so the sheets stay
 * comparable; the artifact in use is printed and written into the contact page
 * so a sheet is never mistaken for the shipped build.
 *
 * Output lands in `ui-gallery/` (gitignored): `raw/` holds one PNG per state and
 * each sheet is a montage of its states, labelled with their names. Tiling needs
 * ImageMagick 7 (`magick`) *and* a font to draw the names with, because montage asks
 * freetype for metrics before it lays anything out and so needs one even for an empty
 * label; `scripts/install-imagemagick7.sh` supplies both on a runner, and
 * `scripts/sheet-tile.mjs` tiles without any text if the font is still missing.
 * Everything else is already a devDependency, because the smoke test this borrows its
 * environment from needs the same things.
 *
 * On the stand-in for Rust: the desktop app's states (the credential vault, the
 * per-instance keys) only render in `mode === 'tauri'`, so this page is given the
 * app's own global with a mock standing in for Rust — the same trick
 * `test-puppeteer-launcher.mjs` uses. What it returns is *Rust's own copy*: the
 * login verdicts in `LOGIN_DETAILS` below, and the PIN bands in
 * `scripts/vault-copy.mjs`, which the smoke test shares. That is deliberate: the
 * sentences are the thing this gallery exists to review, and a mock that invented
 * its own would produce a sheet full of text that ships nowhere.
 */

import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import puppeteer from 'puppeteer';

import { SECRET_SENTENCES } from './vault-copy.mjs';

// The palette, straight from the module the sheet is generated from. Node strips the types,
// so the deck reads the same tokens the launcher does rather than a copy of them.
import { PALETTE, WASHES, paletteTokens, paletteValue, variableName } from '../launcher-ui/src/color-palette.ts';

// The stand-in instance the `server` panes are shot through. Started in the entry
// point below, because it has to be listening before the first pane is driven; the
// panes reach it through `paneUrl` and through this handle.
import { startSelfHostStub } from './self-host-stub.mjs';
// Tiling, and the font a sheet's names are drawn with. Its own module because it is the
// one part of a run that needs something a machine may not have, and because that is
// what it is tested against (see the module).
import { SHEET_FONT, tileSheet } from './sheet-tile.mjs';

const artifactArg = process.argv.find((arg) => arg.startsWith('--artifact='));
const ARTIFACT = resolve(artifactArg ? artifactArg.slice('--artifact='.length) : (process.env.GALLERY_ARTIFACT ?? 'src/launcher.html'));
const OUT_DIR = resolve('ui-gallery');
const RAW_DIR = join(OUT_DIR, 'raw');

/** The stand-in instance the `server` panes are shot through; started below. */
let stub;

/**
 * Viewports are presets rather than numbers at each call site, because the width a
 * state is reviewed at is part of the state: the launcher has three layouts
 * (phone, the narrow breakpoint, and the wide one the footer leaves) and a pane
 * shot at the wrong one proves nothing.
 *
 * `deviceScaleFactor: 2` is so the text survives being tiled four-to-a-row on a
 * sheet somebody is looking at from a distance.
 */
const VIEW = {
  phone: { width: 390, height: 800, deviceScaleFactor: 2 },
  // The one viewport whose layout is triggered by its height rather than its width,
  // and the size it was drawn for: a phone held sideways, short enough that the launcher
  // lays itself out in two columns (see `launcher-ui/src/styles.css`, `orientation: landscape`).
  // 390 tall is the window with the browser's own bar gone, which is the smaller of the
  // two heights a visitor's browser will report; the bar's arrival is what `dvh` follows.
  landscape: { width: 844, height: 390, deviceScaleFactor: 2 },
  wide: { width: 1000, height: 820, deviceScaleFactor: 2 },
  // Tall enough that a dialog never hits its own `max-height: 80vh`, so a pane is
  // the whole dialog rather than a window onto a scrolled one.
  dialog: { width: 900, height: 1700, deviceScaleFactor: 2 }
};

/**
 * What an instance says about a login, copied verbatim from `classify_login` in
 * `src-tauri/src/lib.rs`. Kept in one place here so the sheet and the app cannot
 * disagree about what a verdict reads like.
 */
const LOGIN_DETAILS = {
  accepted: 'The instance asks for a password, and accepts this login.',
  refused: 'The instance refused this login (401).',
  'not-required': 'This instance answered without a password at all: it no longer asks for one.',
  unclear: 'The instance answered 200 with this login and 404 without it, which is not a verdict.',
  unreachable: 'Nothing answered at this address.'
};


/** Where the desktop app's vault file lives, for the `Stored in …` line. */
const VAULT_PATH = 'C:\\Users\\you\\AppData\\Local\\Lithic\\credentials.vault';

/** The PIN every fixture ends up typing. Six characters, the sixth being the submit. */
const PIN = 'L1TH1C';

// --- fixtures ---------------------------------------------------------------

/**
 * A recents row with no disk path. This is what a browser mount's row looks like —
 * a handle has a name and nothing else — and it is *not* a fallback row, which is
 * the distinction the yellow mark exists to draw.
 */
const handleRow = (name) => ({ handle: { name }, tauriPath: null });

/**
 * The clock every fixture is stamped with, so a sheet's dates are comparable
 * between runs rather than being the moment it was shot. A version label is
 * rendered from `ts`, which makes a live `Date.now()` a one-line diff in every
 * PNG it touches.
 */
const SAVED_AT = Date.UTC(2026, 8, 20, 14, 32, 8);

/**
 * A recents row for the index-db fallback: no handle, no path, and marked. Every
 * row this mode can produce carries `browserOnly`, because in this mode nothing
 * was ever written to a file.
 */
const browserRow = (name) => ({ handle: null, tauriPath: null, name, browserOnly: true });

/**
 * A recents row with a path on disk: the desktop app's own shape, and the one a rebuild
 * can find missing. A row with no path is not something a folder was ever meant to hold,
 * so it can never be an orphan.
 */
const diskRow = (name, folder = 'C:\\liths') => ({ name, path: `${folder}\\${name}`, tauriPath: `${folder}\\${name}` });

/** A tiddler snapshot, so a cached Lith has searchable content without a mount. */
const cache = (tiddlers) => ({ text: JSON.stringify(tiddlers) });

/**
 * A cached Lith's body of a given size.
 *
 * An offline row's size column is `formatCacheSize` over this text's own length, so a
 * fixture of a few words photographs `<0.01 MB` three times over and says nothing about
 * what the state looks like with real Liths in it.
 */
const cachedLith = (kilobytes) => cache([{ title: 'Body', text: 'x'.repeat(kilobytes * 1024) }]);

/**
 * Offline mode's list: this device's copies of three of the instance's own Liths, one of
 * them big enough to be worth backing up. The state's whole change is which list is on
 * screen, so the pane is about the rows and the line above them, not the files.
 */
const OFFLINE_CACHES = {
  'search_cache_keeper-notes.lith': cachedLith(48),
  'search_cache_scratchpad.lith': cachedLith(212),
  'search_cache_trip-2026.lith': cachedLith(1400)
};

/** One recorded version, which is what puts the history/download icon on a row. */
const history = (ts = SAVED_AT) => ({ headId: 'v1', versions: [{ id: 'v1', ts, sizeBytes: 120, isBase: true }] });

/**
 * Four recorded versions, oldest first: a full save, then the edits since it. Each
 * `sizeBytes` is the document's own size at that save, not the delta's — which is
 * what `saveVersion` records, and what makes the sizes comparable down the list.
 *
 * The stamps are spread on purpose, because the trail names the distance between two
 * versions in one unit: 90 minutes, then 22.5 hours, then 3 days, so a sheet of this
 * fixture shows the half step, the greatest-unit rule and a plural without a reader
 * having to take any of them on trust.
 */
const versionChain = () => ({
  headId: 'v4',
  versions: [
    { id: 'v1', ts: SAVED_AT - 4 * 86_400_000, sizeBytes: 41_820, isBase: true },
    { id: 'v2', ts: SAVED_AT - 86_400_000, sizeBytes: 42_360 },
    { id: 'v3', ts: SAVED_AT - 5_400_000, sizeBytes: 42_980 },
    { id: 'v4', ts: SAVED_AT, sizeBytes: 43_010 }
  ]
});

/**
 * A chain that re-anchored: the newest version is a full copy tagged `external`,
 * which is what the launcher records when the file on disk drifted from its own
 * HEAD — somebody else's change, taken as the new base.
 */
const driftedChain = () => ({
  headId: 'v2',
  versions: [
    { id: 'v1', ts: SAVED_AT - 86_400_000, sizeBytes: 41_820, isBase: true },
    { id: 'v2', ts: SAVED_AT - 600_000, sizeBytes: 38_400, isBase: true, external: true }
  ]
});

/**
 * One cached wiki, with the stamps a real cache carries.
 *
 * Shared by the two panes that photograph its search panel, because the whole point
 * of the pair is that the same entry answers differently for a body query and for the
 * note's own name. It is also the fixture behind the smoke test's stamp assertions:
 * between the name and the body it holds `archive` and `distinctive` but not `te`,
 * which is the token creaTE d and `text/vnd.tiddlywiki` used to match on.
 */
const cachedArchive = cache([{
  title: 'Archive Box',
  created: '20260816020116648',
  modified: '20260816020116648',
  type: 'text/vnd.tiddlywiki',
  text: 'distinctive local findings'
}]);

/** A 3x2 PNG, so a bookmark row can show a cached instance icon rather than nothing. */
const ICON =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAFUlEQVR42mP8z8Dwn4GBgYGJgYGBHgAeCgIBAAAAAElFTkSuQmCC';

const bookmark = (url, extra = {}) => ({ url, label: url.replace(/^https?:\/\//, ''), ...extra });

/**
 * Three instances, which between them cover every state a key can be in: one the
 * vault holds a login for (green), one it does not (grey), and one that is for the
 * `refused` verdict rather than the `accepted` one — the two have to be different
 * addresses, because the verdict is the instance's, not the dialog's.
 *
 * `www.foobar.com` rather than a reserved `.example` host, because these fixtures are copy:
 * an address a dialog prints ("For www.foobar.com.") has to read as an address, and the
 * reserved name this one used to carry was read as the words "other example". Two of the
 * three share a domain on purpose, so the sheet shows that a login is
 * kept per exact address rather than per site. Neither name is ever fetched or navigated to
 * — every endpoint behind these dialogs is the stand-in — which is also why the unit tests,
 * whose strings nobody reads off a sheet, keep their reserved names.
 */
const BOOKMARKS = [
  bookmark('https://personal.lithic.uk', { icon: ICON }),
  bookmark('https://www.foobar.com'),
  bookmark('https://wiki.foobar.com')
];

// --- the stand-in for Rust --------------------------------------------------

/**
 * Install the app's global and a mock behind it. Must run before any navigation,
 * because the launcher reads `window.__TAURI__` while it boots.
 *
 * Written as one arrow with a single argument because Puppeteer serialises the
 * function itself — it cannot close over anything in this file.
 */
const installRust = (page, config) =>
  // The three verdict sentences arrive as data, because nothing in this file is in
  // scope inside a serialised mock. They are shared with the smoke test.
  page.evaluateOnNewDocument((cfg) => {
    // Every pane that runs in this mode passes a vault config; the fallbacks are here so
    // a pane that only wants the mock behind the app boots anyway, rather than the whole
    // global failing to install and the pane quietly rendering in the wrong mode.
    const entries = (cfg.entries ?? []).map((entry) => ({ ...entry }));
    // No `unlocked`: opening is not a state. Every command that needs the PIN takes it
    // as an argument, opens the vault for the length of that one call and drops it.
    const state = { exists: cfg.exists === true, granted: false, path: cfg.path ?? null };
    const normalise = (address) => {
      try {
        return new URL(address).origin;
      } catch {
        return address;
      }
    };
    const verdict = (origin) => {
      const outcome = cfg.verdicts?.[normalise(origin)] ?? cfg.verdicts?.[origin] ?? cfg.defaultVerdict ?? 'accepted';
      return { outcome, status: outcome === 'unreachable' ? 0 : 200, detail: cfg.details[outcome] };
    };
    const answer = async (command, args = {}) => {
      switch (command) {
        case 'credentials_status':
          return { ...state, count: entries.length };
        case 'credential_coverage':
          // Never needs a secret, which is the point: a row's key is coloured
          // before the PIN has been typed.
          return args.origins.filter((origin) => entries.some((entry) => entry.origin === normalise(origin)));
        case 'list_credentials':
          if (args.secret !== cfg.pin) throw new Error('That PIN does not open the vault.');
          return entries;
        case 'check_credentials_secret': {
          // Rust's rule and its arithmetic: the band comes from the alphabet the PIN
          // uses, and the sentence is that band's own — which is what colours the line.
          const pin = String(args.secret ?? '').toUpperCase();
          if (!/^[0-9A-Z]{6}$/.test(pin)) {
            return { ok: false, problem: 'A PIN is 6 letters or digits.', warning: null, band: null };
          }
          const band = /^[0-9]{6}$/.test(pin) ? 'weak' : /^[A-Z]{6}$/.test(pin) ? 'average' : 'strong';
          return { ok: true, problem: null, band, warning: cfg.secretSentences[band] };
        }
        case 'probe_instance':
          return { state: 'protected', status: 401 };
        case 'unlock_for_instance':
          if (args.secret !== cfg.pin) throw new Error('That PIN does not open the vault.');
          state.granted = true;
          return { origin: args.origin, user: entries[0]?.user ?? 'keeper' };
        case 'check_credential':
          // Authenticated too: the password has to be readable to send it, so the PIN
          // opens the vault for this one call rather than a manager holding it open.
          if (args.secret !== cfg.pin) throw new Error('That PIN does not open the vault.');
          return verdict(args.origin);
        case 'check_login_for_instance': {
          // A delay is how the in-flight state — "Checking…" — gets onto a sheet
          // at all: it only exists between the question and its answer.
          if (cfg.checkDelayMs) await new Promise((done) => setTimeout(done, cfg.checkDelayMs));
          return verdict(args.origin);
        }
        case 'remember_credentials': {
          // With a vault on disk the PIN has to be its own; with none, whatever is
          // typed here becomes the vault's — which is how first use creates one, and
          // why the create shape can save a PIN and a login in one dialog.
          if (state.exists && args.secret !== cfg.pin) throw new Error('That PIN does not open the vault.');
          state.exists = true;
          const origin = normalise(args.origin);
          entries.splice(0, entries.length, ...entries.filter((entry) => entry.origin !== origin), {
            origin,
            user: args.user
          });
          return entries;
        }
        case 'save_login_for_instance':
          state.granted = true;
          return { origin: normalise(args.origin), user: args.user };
        case 'lend_instance_credentials':
          // "Open without saving": the same grant an unlock leaves behind, built from
          // what was typed. No secret is asked for and nothing is written.
          state.granted = true;
          return { origin: normalise(args.origin), user: args.user };
        case 'forget_credentials':
          // Authenticated because it is a change, not because of what it would reveal.
          if (args.secret !== cfg.pin) throw new Error('That PIN does not open the vault.');
          entries.splice(0, entries.length, ...entries.filter((entry) => entry.origin !== normalise(args.origin)));
          return entries;
        case 'destroy_credentials':
          // Unauthenticated on purpose: this is the recovery path from a forgotten PIN.
          state.exists = false;
          entries.length = 0;
          return { ...state, count: 0 };
        case 'instance_cache_search':
          // What the app's own reader answers (`instance_search.rs`): one instance with a
          // cached wiki and one with none. The launcher's page can never read this for
          // itself — an instance is a different origin — which is why the app reads it.
          return args.origins.map((origin) => ({
            origin,
            truncated: false,
            caches: origin === 'https://personal.lithic.uk'
              ? [{ name: 'notes.lith', text: JSON.stringify([{ title: 'Archive Box', text: 'distinctive local findings' }]) }]
              : []
          }));
        case 'read_recents_sidecar':
          // The desktop app's recents are Rust's own sidecar rather than the browser store,
          // so a tauri fixture only becomes a row when it arrives this way. `null` is the
          // mock's answer everywhere this is not configured, which the app already treats
          // as "no sidecar".
          return cfg.sidecarRecents ?? null;
        case 'git_sync_folder':
          // Which folder the dialog names, and whether it is the user's own pick — the
          // state the "Use the automatic folder" line exists for. The mock's default is
          // `null` everywhere this is not configured, which the app reads as "keep the
          // folder I derived", so panes about anything else are unchanged.
          return cfg.syncFolder ?? null;
        case 'git_sync_coverage':
          // Wiki path → the repository root that covers it. The default is an empty map,
          // which is the honest answer for a fixture that is inside no repository —
          // `null` would be a read that failed, which is a different thing and one the
          // app rightly trips over. A pane about the not-backed-up mark sets
          // `syncCoverage` so one row is covered and the other is not: with nothing
          // covered the mark never renders, because "not backed up" would then be true
          // of every row and say nothing about any particular one.
          return cfg.syncCoverage ?? {};
        case 'list_folder_liths':
          // A fixture row's folder, listed flat. Empty is a real answer from Rust, and the
          // one that makes each row with a path an orphan — which is the state that puts
          // the modal on the sheet.
          return [];
        case 'lock_credentials':
          // Nothing is open to close: this only drops the grant a load left behind.
          state.granted = false;
          return { ...state, count: entries.length };
        case 'platform_capabilities':
          // What the platform can install. Asked before the offer may exist at all, and a
          // read that fails is no install: with this silent the install-offer panes had no
          // offer to photograph, however uninstalled the fixture was. Answered as a platform
          // that has an install does, which is the one these panes are about.
          //
          // `credentials` is answered too, and it is the one field here a pane ever wants the
          // other way round: the vault is drawn from this flag, and the phone is the build
          // that is told no. A pane that says nothing gets the desktop's answer, which is
          // also what the app reads out of a field a Rust side older than it never sent.
          return {
            install: true,
            launch_entry: 'application-menu',
            credentials: cfg.credentials !== false
          };
        case 'install_status':
          // The footer's own question: is there a copy on disk, and is it this build's?
          // `cfg.install` is the answer, and its default is the state every other tauri
          // pane was already in — this used to fall through to `null`, which the app
          // catches as "uninstalled", so the answer here is the same one it read then.
          // `runningFromInstall` is the third fact the footer reads: only a copy that IS
          // the installed file asks about releases.
          return {
            installed: (cfg.install ?? 'uninstalled') !== 'uninstalled',
            up_to_date: cfg.install !== 'stale',
            running_from_install: cfg.runningFromInstall === true
          };
        case 'install_offer_status':
          // Dismissal lives beside the exe in this mode. No pane dismisses the offer,
          // so it is always still on show.
          return { installed: (cfg.install ?? 'uninstalled') !== 'uninstalled', dismissed: false };
        case 'install_update_check':
          // The release question, answered by `cfg.updateAvailable`. The URL is Rust's
          // answer rather than a literal in the page — the page never carries the address
          // — so this is a copy of what it would return.
          return {
            available: cfg.updateAvailable === true,
            url: 'https://github.com/Xyvir/Lithic-UK/releases/latest',
            latest: cfg.latestRelease ?? ''
          };
        case 'save_lith_file':
          // The app's own write. Rust opens the dialog, writes the bytes and returns the path,
          // and a returned path is exactly what the launcher reads as a confirmed save. No file
          // is written here and none needs to be: the pane is about the sentence that answer
          // earns, and inventing a path is the whole of what this side of the bridge sees.
          return { name: args?.suggestedName ?? 'copy.lith', path: `C:/liths/${args?.suggestedName ?? 'copy.lith'}` };
        case 'open_external':
          // The offer's action in this mode: the invoke is recorded above, and a
          // headless shot has no window to open.
          return null;
        default:
          // Everything else: no answer, which every caller already treats as
          // "absent". Recents sidecars and backup coverage land here.
          return null;
      }
    };
    // Let a test read back what was asked, from outside the page.
    window.__lithicVault = { calls: [] };
    window.__TAURI__ = {
      core: {
        invoke: (command, args) => {
          window.__lithicVault.calls.push({ command, args });
          try {
            return Promise.resolve(answer(command, args));
          } catch (error) {
            // A command that refuses has to reject the way Rust's does.
            return Promise.reject(error);
          }
        }
      },
      event: { listen: () => Promise.resolve(() => {}) }
    };
  }, { secretSentences: SECRET_SENTENCES, ...config });

// --- driving the page -------------------------------------------------------

const settle = (page, ms = 260) => page.evaluate((wait) => new Promise((done) => setTimeout(done, wait)), ms);

/**
 * Type a PIN the way it is meant to be entered: into the first box, by keyboard,
 * the sixth character being the submit. Driving the boxes one at a time would
 * photograph six inputs rather than the entry method.
 */
async function typePin(page, container, pin) {
  const boxes = await page.$$(`${container} .pin-box`);
  if (boxes.length !== 6) throw new Error(`${container} expected six PIN boxes, saw ${boxes.length}`);
  await boxes[0].click();
  await page.keyboard.type(pin);
}

/**
 * Click one of a dialog's action buttons, by its label.
 *
 * By label rather than by position because the same dialog offers different actions
 * in different states, and scoped to a dialog because a confirmation opened on top
 * of one repeats the word that opened it.
 */
async function clickAction(page, scope, label) {
  await page.evaluate((selector, text) => {
    const button = [...document.querySelectorAll(selector)].find((node) => node.textContent.trim() === text);
    if (!button) throw new Error(`no ${selector} saying ${text}`);
    button.click();
  }, scope, label);
}

/**
 * Drive the self-host backup dialog to its repository picker, through the stand-in
 * instance: the device flow's first two steps, then the person at github.com typing
 * the code, which is the one part nothing can imitate from this side.
 *
 * Settled before it returns, so a pane photographs the picker rather than a spinner
 * over one.
 */
async function reachRepoPicker(page) {
  await page.click('.heading .sync-button');
  await page.waitForSelector('.git-sync-modal');
  await clickAction(page, '.git-sync-modal .modal-action', 'Connect to GitHub');
  await page.waitForSelector('.git-sync-modal .user-code-display');
  stub.authorize();
  await page.waitForSelector('.git-sync-modal .repo-card.create', { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('.git-sync-modal .sync-progress') === null);
}

/** The vault manager opens from the bookmark dialog, which owns the same addresses. */
async function openVaultManager(page) {
  await page.click('.action-pair .bookmark-button');
  await page.waitForSelector('.vault-manager-button');
  await page.click('.vault-manager-button');
  await page.waitForSelector('.vault-modal');
}

/**
 * Press the key on one bookmark row.
 *
 * It is the only way a login is written, so a pane about writing one starts here: for
 * an address with nothing saved it opens the dialog below, and for one the vault holds
 * it opens the list instead. The address is the row's own either way.
 */
async function openRowKey(page, label) {
  await page.evaluate((text) => {
    const row = [...document.querySelectorAll('.bookmark-row')].find((node) => node.textContent.includes(text));
    if (!row) throw new Error(`no bookmark row for ${text}`);
    row.querySelector('.vault-row-button').click();
  }, label);
  await page.waitForSelector('.credential-offer-user');
  await settle(page, 260);
}

/** Type the one login the dialog describes, and let the instance answer. */
async function typeOfferedLogin(page, waitMs) {
  await page.type('.credential-offer-user', 'keeper');
  await page.type('.credential-offer-password', 's3cret');
  await settle(page, waitMs);
}

/**
 * Take this page's network away, the way a lost connection does.
 *
 * Chrome's own emulation, rather than the page being told it is offline: `navigator.onLine`
 * flips, the `offline` event fires, and every request the page makes afterwards fails at
 * the network instead of with a status. Those are the two inputs offline mode is decided
 * from (see `offline-mode.ts`), so what the pane photographs is the state rather than a
 * fixture standing in for it.
 */
async function goOffline(page) {
  // Settled first, because what the state is *missing* is part of it: the instance icon
  // is read over the network at boot, so taking the network away too early loses it — and
  // the same pane then photographs with an icon or without one depending on the run.
  // Everything this page has to say it says within this wait, and afterwards it can only
  // say less.
  await settle(page, 400);
  await page.emulateNetworkConditions({ offline: true, download: 0, upload: 0, latency: 0 });
  await settle(page, 500);
}

/** Open a bookmarked instance by its label, the way a cursor would. */
async function openBookmark(page, label) {
  await page.evaluate((text) => {
    const row = [...document.querySelectorAll('.bookmark-row')].find((node) => node.textContent.includes(text));
    if (!row) throw new Error(`no bookmark row for ${text}`);
    row.querySelector('.bookmark-name').click();
  }, label);
}

/**
 * Queue a pending import, which is the state the corner window is drawn for: a note cut out of
 * a cached Lith, waiting for the next mount.
 *
 * The sequence is the one the smoke test's live self-host leg drives, and it is the only route
 * to this window. Nothing here is planted: the row exists because the store answers with it,
 * the panel beside it exists because a pass read that Lith onto this device, and the query is
 * the store's own filler body, so what the pane photographs is the read-through path rather
 * than a cache the pane wrote for itself.
 *
 * The rebuild control is what runs that pass here. It is the one control in the launcher that
 * re-lists an instance's store and indexes what it finds, and indexing is what fills this
 * device's cache of the Lith (`Re-indexed 1 lith`, and the row's history icon arrives with it).
 * The other route is a whole GitHub setup, which is not a photograph's business.
 *
 * The Lith is then taken out of the store before the panel is clicked, and that is load rather
 * than decoration: the same click also opens the Lith, and a launcher that opened would be a
 * launcher with no window left on screen. A failed open is what leaves the queue visible, and
 * it is the state the smoke test asserts on as well.
 */
async function queuePendingImport(page, name) {
  stub.addLith(name, new Date('2026-09-20T09:00:00Z'), 204800);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.recent-row.remote-row');
  // The row's own history icon is the receipt for the read that fills the cache, so waiting
  // for it is waiting for this window's reason to exist rather than for a sleep. In self-host
  // the rebuild asks nothing first: there are no orphaned rows to warn about.
  await page.click('.reset-cache');
  // Every wait and every click below is scoped to THIS Lith's own row, because the store is one
  // per run and the panes before this one have their own Liths in it: a document-wide
  // `waitForSelector('.cache-preview')` is satisfied by a neighbour's row, and a
  // document-wide click would then open that neighbour's Lith, which is still in the store.
  await page.waitForFunction(
    (lith) =>
      [...document.querySelectorAll('.recent-row.remote-row')].some(
        (row) => row.textContent.includes(lith) && row.querySelector('.cache-history-button')
      ),
    { timeout: 20000 },
    name
  );
  await page.type('input.recent-search', 'instance');
  await page.waitForFunction(
    (lith) =>
      [...document.querySelectorAll('.recent-row.remote-row')].some(
        (row) => row.textContent.includes(lith) && row.querySelector('.cache-preview')
      ),
    { timeout: 20000 },
    name
  );
  const index = stub.state.liths.findIndex((lith) => lith.name === name);
  if (index < 0) throw new Error(`the store never held ${name} for the panel to cut a note from`);
  stub.state.liths.splice(index, 1);
  await page.evaluate((lith) => {
    const row = [...document.querySelectorAll('.recent-row.remote-row')].find((node) => node.textContent.includes(lith));
    if (!row) throw new Error(`no row for ${lith} to click the panel on`);
    row.querySelector('.cache-preview').click();
  }, name);
  await page.waitForSelector('.pending-imports li', { timeout: 20000 });
  await settle(page, 300);
}

/**
 * Three notes as one dropped Lith. The titles are the whole of it, because a row draws a
 * title and nothing else, and three is the number the list is worth reading with.
 */
const QUEUED_NOTES = ['Trip notes', 'Reading list', 'Sourdough recipe'];

/**
 * Queue notes by dropping a Lith on the launcher.
 *
 * This is the route to the queued-imports window that exists at EVERY width, which is why the
 * window can be drawn on a phone at all: the panel a cached body match draws beside a row (the
 * one pane 271 fills the queue through) is `display: none` below 950px, and a drop needs no
 * panel. It is also the ordinary case: three notes and nowhere to put them yet.
 *
 * The drop is real — the monolith the launcher's own reader parses, handed over as a `File` the
 * way the OS hands one over — so the rows are the dropped document's own titles rather than a
 * queue this fixture wrote for itself. Nothing mounts, because a gesture carrying no page has no
 * page to open: the launcher stays where it is and the window is the answer.
 */
async function dropQueuedNotes(page, titles) {
  await page.evaluate((names) => {
    const body = names
      .map((title) => `title: ${title}\ntype: text/vnd.tiddlywiki\n\nWaiting for the next mount.`)
      .join('\n⁂⁂⁂\n');
    const transfer = new DataTransfer();
    transfer.items.add(new File([body], 'queued-notes.lith', { type: 'text/plain' }));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  }, titles);
  await page.waitForSelector('.pending-imports', { timeout: 20000 });
  await settle(page, 300);
}

/**
 * Fold the window's list away, or open it, whichever the pane is about.
 *
 * The two states are one click apart and that click is the only way between them, because the
 * launcher does not open this window the same way at every width: `pendingCollapsed` starts from
 * the phone's own media query, so a phone and a sideways phone get the bar and a desktop gets the
 * list. Asked of the DOM rather than assumed from the width, so each pane says which state it
 * wants instead of the drive depending on a breakpoint staying what it is today.
 */
async function setPendingFold(page, folded) {
  const isFolded = await page.evaluate(() => Boolean(document.querySelector('.pending-imports.collapsed')));
  if (isFolded === folded) return;
  await page.click('.pending-fold');
  await settle(page, 250);
}

/**
 * The claim every state of the queued-imports window makes, and the only thing that makes the six
 * panes tests rather than pictures: the window is on the screen, it is inside the viewport it is
 * fixed to the corner of, it says which state it is in, and an open one draws exactly the rows the
 * drop carried.
 *
 * The window's own existence is the claim, not a formality. `expect` waits for presence, and a
 * `display: none` element is present: a pane whose popover never appeared would be a picture of a
 * launcher with nothing on it, which is the failure mode of every pane about an overlay and the one
 * a reader cannot tell from a window that is simply very small.
 *
 * All six states are one of these two, which is the point of writing it once: the pair on each
 * sheet has to make the same claim at every width, or the deck is six pictures of six different
 * things that look alike.
 */
function assertQueuedWindow({ folded }) {
  return async ({ query, evaluate }) => {
    const shown = await evaluate(() => {
      const node = document.querySelector('.pending-imports');
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return {
        drawn: style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0,
        inside:
          rect.top >= 0 &&
          rect.left >= 0 &&
          rect.bottom <= window.innerHeight &&
          rect.right <= window.innerWidth,
        expanded: node.querySelector('.pending-fold')?.getAttribute('aria-expanded') ?? null
      };
    });
    if (!shown) throw new Error('the queued-imports window is not on the page at all');
    if (!shown.drawn) throw new Error('the queued-imports window is on the page and not drawn');
    if (!shown.inside) throw new Error('the queued-imports window reaches outside the window it is fixed to');
    if (shown.expanded !== String(!folded)) {
      throw new Error(
        `the window says its list is ${shown.expanded === 'true' ? 'shown' : 'hidden'}, and this pane is the other state`
      );
    }
    if (folded) {
      if ((await query('.pending-imports ul')).visibleCount !== 0) {
        throw new Error('the folded window is still drawing its list');
      }
      return;
    }
    const rows = (await query('.pending-imports li')).visibleCount;
    if (rows !== QUEUED_NOTES.length) {
      throw new Error(`the open window draws ${rows} rows where the drop carried ${QUEUED_NOTES.length}`);
    }
  };
}

// --- the sheets -------------------------------------------------------------

/**
 * A pane is one state, photographed once.
 *
 *   name    the PNG's name, and so its label on the sheet. Numbered, because the
 *           numbering is the reading order.
 *   mode    'tauri' installs the stand-in for Rust and opens the desktop app;
 *           'self-host' and 'webapp' are what the artifact resolves to otherwise.
 *   seed    declarative fixtures, applied before the app reads anything.
 *   drive   what a person would do to get here.
 *   expect  the selector that proves the state arrived. If this never appears the
 *           pane fails loudly, so a sheet cannot show an empty pane silently.
 *   verify  what the picture cannot say: a callback run once the state has arrived and
 *           before the shot, given `{ evaluate, query }` and throwing on a claim that
 *           does not hold. This is what makes a pane a test rather than a photograph,
 *           and it is read-only by design — a pane's state is the `drive`'s business,
 *           so nothing here clicks anything, and the pane is framed as the `drive` left
 *           it. A handful of panes of the deck carry one; the rest are pictures, which is fine
 *           until a number in a comment is the only thing holding a layout together.
 *           Where a claim is about a second state (the buttons coming back when a dialog
 *           closes), it belongs in the smoke test, which drives a page rather than
 *           photographing it.
 *   clip    crop to this element (plus `pad`) instead of the whole viewport, which
 *           is how the dialog panes stay comparable at a readable size.
 *   scale   device pixels per CSS pixel, over the viewport's own. For the few
 *           controls whose whole subject is smaller than a sheet's thumbnail, and
 *           where a crop would otherwise be a smudge: the window is still laid out
 *           at `view`'s size, so nothing but the resolution changes.
 *   modal   the dialog or named window this pane photographs, named by its
 *           `aria-labelledby` id — or its own `aria-label`, for the entries that have no
 *           heading to point at (the inline title field, and the queued-imports window).
 *           The walk asserts it is in the DOM before the shot, and every claim is what
 *           the coverage report at the end of the run is built from.
 *   locale  read this pane in another language the deck carries (`es`), which it asks for
 *           as `?lang=`. That is the review path, and the reason a translation can be
 *           looked at before it ships: one artifact, every language in it. A deployment
 *           ships one language instead, chosen when the launcher is built
 *           (`VITE_LAUNCHER_LOCALE`, see `launcher-ui/src/copy.ts`).
 *   detect  run this pane in a browser whose own language is this tag (`es-ES`), with no
 *           `lang=` on the URL, so the language arrives the way it reaches a visitor,
 *           through the environment rather than through the address. It needs a browser of
 *           its own, launched with both `--lang` and `--accept-lang`, since the shared one
 *           speaks this machine's language: a browser preference cannot be set from a page.
 */
/**
 * The landscape card's own geometry, asserted rather than looked at.
 *
 * Two of the three controls in the card are full width and Mount a Lith shares its row with the
 * bookmark tile, so the edge they can all hold is where that button's centered label starts. A
 * box's own left edge says nothing about where its type begins, so each control is read as ink:
 * its border box's edge plus its own border and padding, which is where the offset is carried.
 *
 * It is one helper for both panes because the two are supposed to be one card. `placeholder`
 * asks for the empty state's extra claim: the rows are there, they are disabled, and they are
 * out of the accessibility tree, since there is nothing for them to do yet.
 *
 * Two facts about the layout are measured off the page rather than read off the stylesheet,
 * because both are arithmetic done in CSS and arithmetic is where a layout drifts:
 *
 *   * the title band is CAPPED at a quarter of the column. The band is the one row that gives,
 *     so a band taller than its quarter is room taken from the rows below it. Everything under
 *     it is one height (`--landscape-row`, derived from the window at `main.container` in
 *     styles.css): the search box, the action card's three rows and the recent rows.
 *   * a recent row is the height of the card's own buttons, which is what makes the left
 *     column's controls and the right column's rows read as one set of rows rather than as two
 *     lists that happen to sit side by side. There is no row to read in the empty pane, which is
 *     why this one is checked when there is one.
 */
async function assertLandscapeCard(page, { placeholder = false } = {}) {
  const measured = await page.evaluate(() => {
    const box = (node) => {
      const rect = node.getBoundingClientRect();
      return {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
        middle: rect.left + rect.width / 2
      };
    };
    const ink = (node) => {
      const style = getComputedStyle(node);
      return (
        box(node).left +
        (Number.parseFloat(style.borderLeftWidth) || 0) +
        (Number.parseFloat(style.paddingLeft) || 0)
      );
    };
    const nodes = {
      mountLabel: document.querySelector('.mount-label'),
      mountButton: document.querySelector('.mount-button'),
      newButton: document.querySelector('.new-blank-button'),
      newLabel: document.querySelector('.new-blank-label'),
      reset: document.querySelector('.recent-foot .reset-cache'),
      search: document.querySelector('.recent-search'),
      card: document.querySelector('.action-card'),
      heading: document.querySelector('.heading'),
      container: document.querySelector('main.container')
    };
    if (Object.values(nodes).some((node) => !node)) return null;
    // The column is the container's content box: the window less its own padding, which is what
    // the title band's quarter is a quarter OF.
    const containerStyle = getComputedStyle(nodes.container);
    const column =
      nodes.container.clientHeight -
      (Number.parseFloat(containerStyle.paddingTop) || 0) -
      (Number.parseFloat(containerStyle.paddingBottom) || 0);
    const recentRow = document.querySelector('.recent-row');
    const panel = document.querySelector('.recent-list, .recent-list-empty');
    return {
      mountInk: ink(nodes.mountLabel),
      newInk: ink(nodes.newLabel),
      resetInk: ink(nodes.reset),
      mountMiddle: box(nodes.mountLabel).middle,
      mountButtonMiddle: box(nodes.mountButton).middle,
      mountSlack: box(nodes.mountButton).right - box(nodes.mountLabel).right,
      mountButton: box(nodes.mountButton),
      newButton: box(nodes.newButton),
      reset: box(nodes.reset),
      search: box(nodes.search),
      card: box(nodes.card),
      insetTop: box(nodes.newButton).top - box(nodes.card).top,
      insetBottom: box(nodes.card).bottom - box(nodes.reset).bottom,
      gapAbove: box(nodes.mountButton).top - box(nodes.newButton).bottom,
      gapBelow: box(nodes.reset).top - box(nodes.mountButton).bottom,
      resetCount: document.querySelectorAll('.recent-foot .reset-cache').length,
      resetDisabled: nodes.reset.disabled,
      dimmed: nodes.reset.closest('[aria-hidden="true"]') !== null,
      searchDisabled: nodes.search.disabled,
      band: box(nodes.heading).height,
      column,
      row: recentRow ? box(recentRow).height : null,
      panelBottom: panel ? box(panel).bottom : null
    };
  });
  if (!measured) throw new Error('the landscape card could not be measured');

  // Mount a Lith stays centered in its own button...
  if (Math.abs(measured.mountMiddle - measured.mountButtonMiddle) > 1) {
    throw new Error('Mount a Lith label is not centered in its button');
  }
  // A button no wider than its own label cannot be centered, so there is nothing for the
  // other labels to align to and the checks below would pass on a layout that had none.
  if (measured.mountSlack < 2) {
    throw new Error('Mount a Lith fills its button, so the labels have no alignment to hold');
  }
  // ...and the other two controls' type starts on that same column, which is the alignment
  // three boxes of two different widths cannot get from centering them.
  const column = Math.round(measured.mountInk);
  for (const [what, where] of [
    ['New Blank Lith', measured.newInk],
    ['the reset control', measured.resetInk]
  ]) {
    if (Math.abs(where - measured.mountInk) > 1) {
      throw new Error(`${what} starts at ${Math.round(where)}px; the label column is at ${column}px`);
    }
  }
  // The reset control is the card's own last button, not a control that happens to be near it:
  // the same width as New Blank Lith (so it spans the card's content box, which is a fact about
  // the foot's margin and the card's border), the same gap above it as the two rows above have
  // between them, and the same inset from the card's bottom edge as they have from its top.
  if (Math.abs(measured.reset.left - measured.newButton.left) > 1 || Math.abs(measured.reset.right - measured.newButton.right) > 1) {
    throw new Error(
      `the reset control spans ${Math.round(measured.reset.left)} to ${Math.round(measured.reset.right)}px; the card's buttons span ${Math.round(measured.newButton.left)} to ${Math.round(measured.newButton.right)}px`
    );
  }
  if (Math.abs(measured.reset.height - measured.newButton.height) > 1) {
    throw new Error('the reset control is not the height of the card\u2019s own buttons');
  }
  if (Math.abs(measured.gapAbove - measured.gapBelow) > 1 || measured.gapBelow < 2) {
    throw new Error(
      `the reset control sits ${measured.gapBelow.toFixed(1)}px under Mount a Lith, which the row above it is not (${measured.gapAbove.toFixed(1)}px)`
    );
  }
  if (Math.abs(measured.insetTop - measured.insetBottom) > 1) {
    throw new Error(
      `the card's buttons start ${measured.insetTop.toFixed(1)}px inside its top edge and the reset control ends ${measured.insetBottom.toFixed(1)}px inside its bottom one`
    );
  }
  // The search row is what the header band is measured against, so the placeholder keeps its
  // size: the field and the card's own rows are the same height, in both states.
  if (Math.abs(measured.search.height - measured.reset.height) > 1) {
    throw new Error(
      `the search box is ${measured.search.height.toFixed(1)}px tall beside a ${measured.reset.height.toFixed(1)}px row under the card`
    );
  }
  // The band gives its room to the rows under it, so a band past its quarter is a band being
  // taller than this layout allows rather than a column that is too short. This is the rule for
  // the card in its full shape, which is the shape every pane that calls this draws: the two-row
  // card of pane 140 is the one state that pays for a missing control out of the band, and it
  // asserts its own geometry (see `assertColumnsLevel`).
  if (measured.band > measured.column * 0.25 + 1) {
    throw new Error(
      `the title band is ${measured.band.toFixed(1)}px of a ${measured.column.toFixed(1)}px column, which is more than the quarter it is capped at`
    );
  }
  // The two columns draw one height, which is what makes them symmetrical: the card's buttons and
  // a recent row are the same box, and so is the search box above them (checked above).
  if (measured.row !== null && Math.abs(measured.row - measured.newButton.height) > 1) {
    throw new Error(
      `a recent row is ${measured.row.toFixed(1)}px tall beside the card's ${measured.newButton.height.toFixed(1)}px rows`
    );
  }
  assertColumnsLevel(measured);
  if (placeholder) {
    if (measured.resetCount !== 1) throw new Error(`the empty card draws ${measured.resetCount} reset controls, not one`);
    if (!measured.resetDisabled || !measured.searchDisabled) {
      throw new Error('the empty state\u2019s search box and reset control are live, so a tap does nothing');
    }
    if (!measured.dimmed) throw new Error('the empty state\u2019s reset control is not out of the accessibility tree');
  }
  return measured;
}

/**
 * The two columns end level, which is the one thing that holds in every landscape state: the
 * list's panel and the action card are the same three grid rows, so a state that draws fewer rows
 * in the card is a card that stops higher with the title band above it taking the room, and never
 * a card that leaves a strip of empty column under itself.
 *
 * It is its own helper because `assertLandscapeCard` cannot read the state that needs it most:
 * offline mode draws no reset control at all (there is nothing left to rebuild or clear), so
 * there is no card to read as three rows and none of that helper's other checks mean anything.
 * This one asks a question both states can answer.
 */
function assertColumnsLevel({ card, panelBottom }) {
  if (panelBottom === null) return;
  if (Math.abs(panelBottom - card.bottom) > 1) {
    throw new Error(
      `the recent list ends at ${panelBottom.toFixed(1)}px and the action card at ${card.bottom.toFixed(1)}px, so the two columns are not level`
    );
  }
}

/**
 * The PIN row is centred in the dialog that carries it, and two rows in one dialog line up.
 *
 * The same boxes are drawn in four dialogs (the manager's unlock, the per-instance prompt and
 * the two rows of the one that writes a credential), and they are the same width in each, so the
 * row reads as the same object wherever it appears. Whether it is CENTRED is the part a picture
 * cannot settle: a row hugging the left edge of a dialog looks plausible on its own, and only
 * the sheet, read side by side, shows that the others sit in the middle.
 *
 * The reference is the dialog's content box (its rect less its padding and border), because that
 * is the space the row is centred in, and the boxes are measured off the `.pin-entry` the four
 * dialogs share rather than off the row: the strength word rides in the same grid row, and a row
 * centred on its own ink would be pushed left by the length of a word about the PIN.
 *
 * The second claim is the one that needs the pair. The dialog that chooses a PIN and asks for it
 * again draws two of these rows, and their boxes have to start at the same place; two rows
 * centred independently do not, because only one of them carries the word.
 *
 * The word is the third claim, and it is the reason this cannot be left to the eye: it rides on
 * the entry's label line, at the far end of a row that is only as wide as the boxes, so on a
 * narrow dialog it is the first thing to meet the label and the last thing to have room. A word
 * that overlaps the label or reaches past the dialog's padding is a word nobody can read, and
 * neither shows up in a screenshot of a desktop dialog.
 */
async function assertPinsCentred(page) {
  const rows = await page.evaluate(() => {
    const visible = (node) => {
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return (
        style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0
      );
    };
    const inset = (node) => {
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      const num = (value) => Number.parseFloat(value) || 0;
      return {
        left: rect.left + num(style.borderLeftWidth) + num(style.paddingLeft),
        right: rect.right - num(style.borderRightWidth) - num(style.paddingRight)
      };
    };
    return [...document.querySelectorAll('.vault-pin')].filter(visible).map((row) => {
      const dialog = row.closest('.launcher-modal');
      const entry = row.querySelector('.pin-entry');
      const label = row.className;
      if (!dialog) return { label, error: 'has no .launcher-modal above it' };
      if (!entry || !visible(entry)) return { label, error: 'draws no visible .pin-entry' };
      // The boxes themselves rather than the entry above them, which carries the label row too:
      // what is centred is the boxes, and what the strength word has to clear is their top edge.
      const boxRow = row.querySelector('.pin-boxes');
      if (!boxRow || !visible(boxRow)) return { label, error: 'draws no visible .pin-boxes' };
      const boxes = boxRow.getBoundingClientRect();
      const content = inset(dialog);
      const span = (node) => {
        if (!node || !visible(node)) return null;
        const rect = node.getBoundingClientRect();
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
      };
      return {
        label,
        dialog: dialog.className,
        boxes: { left: boxes.left, right: boxes.right, top: boxes.top, bottom: boxes.bottom },
        boxesLeft: boxes.left,
        boxesRight: boxes.right,
        boxesCentre: boxes.left + boxes.width / 2,
        contentLeft: content.left,
        contentRight: content.right,
        contentCentre: (content.left + content.right) / 2,
        band: span(row.querySelector('.vault-band')),
        labelText: span(row.querySelector('.pin-label'))
      };
    });
  });
  const byDialog = new Map();
  for (const row of rows) {
    if (row.error) throw new Error(`a PIN row (.${row.label}) ${row.error}`);
    const off = row.boxesCentre - row.contentCentre;
    if (Math.abs(off) > 1) {
      throw new Error(
        `the PIN boxes in .${row.label} sit ${off > 0 ? '+' : ''}${off.toFixed(1)}px off the centre of ` +
          `${row.dialog.split(' ')[0]}'s content box (boxes ${row.boxesLeft.toFixed(1)}..${row.boxesRight.toFixed(1)} ` +
          `against ${row.contentLeft.toFixed(1)}..${row.contentRight.toFixed(1)})`
      );
    }
    if (row.band) {
      if (row.band.bottom > row.boxes.top + 1) {
        throw new Error(
          `the strength word in .${row.label} runs ${(row.band.bottom - row.boxes.top).toFixed(1)}px into the boxes below it`
        );
      }
      if (row.band.right > row.contentRight + 1 || row.band.left < row.contentLeft - 1) {
        throw new Error(
          `the strength word in .${row.label} spans ${row.band.left.toFixed(1)}..${row.band.right.toFixed(1)}, outside the ` +
            `${row.contentLeft.toFixed(1)}..${row.contentRight.toFixed(1)} the dialog gives it`
        );
      }
      if (row.labelText && row.band.left < row.labelText.right + 4) {
        throw new Error(
          `the strength word in .${row.label} starts ${(row.band.left - row.labelText.right).toFixed(1)}px from the end of ` +
            `the label beside it, so the two meet on the line`
        );
      }
    }
    byDialog.set(row.dialog, [...(byDialog.get(row.dialog) ?? []), row]);
  }
  for (const [dialog, group] of byDialog) {
    if (group.length < 2) continue;
    const lefts = group.map((row) => row.boxesLeft);
    const spread = Math.max(...lefts) - Math.min(...lefts);
    if (spread > 1) {
      throw new Error(
        `the ${group.length} PIN rows of ${dialog.split(' ')[0]} start ${spread.toFixed(1)}px apart, so their boxes do not line up`
      );
    }
  }
}

/**
 * The whole-instance export's mark, in front of its label, where a dialog offers that download.
 *
 * `dialog` is the dialog's own selector. Read from the DOM rather than looked at in the picture,
 * because the position is the claim: the mark is the button's first element, so it leads the
 * label instead of trailing it, and it holds no colour of its own, since it is filled from the
 * button's ink. The rebuild dialog is the reason this exists at all: it is one of the three
 * places the export is offered and the one the smoke test cannot reach, because reaching it
 * needs a cached Lith the store does not hold.
 */
async function assertFullBackupMark(page, dialog) {
  if ((await page.query(`${dialog} .full-backup-icon`)).count !== 1) {
    throw new Error(`${dialog} offers its full backup without the export mark`);
  }
  const mark = await page.evaluate((selector) => {
    const button = document.querySelector(`${selector} .full-backup-button`);
    const drawing = button?.firstElementChild ?? null;
    if (!drawing?.classList.contains('full-backup-icon')) return { leads: false };
    // Measured rather than counted: the label is a text node, so a drawing placed after it
    // would still be the button's first element. What says the mark is in front is that its
    // box ends where the label's own ink begins.
    const label = [...button.childNodes].find((node) => node.nodeType === 3 && node.textContent.trim() !== '');
    if (!label) return { leads: false };
    const range = document.createRange();
    range.selectNode(label);
    return {
      leads: drawing.getBoundingClientRect().right <= range.getBoundingClientRect().left + 0.5,
      discs: drawing.querySelectorAll('g > path').length,
      paths: drawing.querySelectorAll('path').length,
      literals: /#[0-9a-f]{3,8}|rgba?\(/i.test(drawing.outerHTML),
      text: button.textContent.trim()
    };
  }, dialog);
  if (!mark.leads) {
    throw new Error(`${dialog} draws the export mark beside or after its label rather than in front of it`);
  }
  if (mark.discs !== 4) {
    throw new Error(
      `${dialog} draws ${mark.discs} of the export mark's disc paths (${mark.paths} paths in all), and the disc stack has four`
    );
  }
  if (mark.literals) {
    throw new Error(`${dialog} draws the export mark with a colour of its own, so it stops following the button`);
  }
  if (mark.text !== 'Download Full Backup') {
    throw new Error(`${dialog} calls its full backup ${mark.text}`);
  }
}

/**
 * Every dialog, defined once and shot at every viewport.
 *
 * The deck had each dialog at exactly one size before this, and that size was a preset rather
 * than a device: `dialog` is 900 by 1700, tall enough that no dialog ever meets its own
 * `max-height: 80vh`, which is what makes those pictures comparable and also why none of them
 * says anything about the window a person is holding. A dialog at 390 by 800 is the other half
 * of that question, and the half with the failures in it.
 *
 * So a state is written once here and instantiated three times below, at the phone, the sideways
 * phone and the wide window. One definition is the point: a fixture cannot drift between the
 * three, and the only thing that differs between the pictures is how much room the window gives
 * the dialog. None of these is a second copy of a pane above with a different clip.
 *
 * A drive that plants a Lith in the stand-in store names it after the pane it is running in
 * (`paneName`), and that is load rather than tidiness: the three panes of one state run against
 * one store in one process, and two Liths under one name are two rows of one file, which the
 * list draws as a duplicate.
 */
const DIALOG_STATES = [
  {
    // How a server enters the list at all, and the only dialog that owns an address.
    slug: 'bookmark',
    modal: 'bookmark-title',
    mode: 'tauri',
    seed: { bookmarks: BOOKMARKS },
    rust: { exists: true, pin: PIN, entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }], path: VAULT_PATH },
    drive: async (page) => {
      await page.click('.action-pair .bookmark-button');
      await page.waitForSelector('.bookmark-modal');
      await settle(page, 300);
    },
    clip: '.bookmark-modal',
    expect: '.bookmark-modal'
  },
  {
    // The PIN one instance asks for, which is a different dialog from the manager's: this one
    // carries no list, no Forget Everything and no way past it.
    slug: 'instance-unlock',
    modal: 'instance-unlock-title',
    mode: 'tauri',
    seed: { bookmarks: BOOKMARKS },
    rust: { exists: true, pin: PIN, entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }], path: VAULT_PATH },
    drive: async (page) => {
      await openBookmark(page, 'personal.lithic.uk');
      await page.waitForSelector('.instance-unlock-pin');
      await settle(page, 300);
    },
    clip: '.vault-modal',
    expect: '.instance-unlock-pin'
  },
  {
    // The icon this deployment is known by: the only dialog in the launcher that exists for
    // one mode, and the one whose grid is a different number of columns at every width.
    slug: 'instance-icon',
    modal: 'emoji-title',
    mode: 'self-host',
    drive: async (page) => {
      await page.click('.brand-icon-wrap.pickable');
      await page.waitForSelector('.emoji-modal');
      await settle(page, 300);
    },
    clip: '.emoji-modal',
    expect: '.emoji-grid'
  },
  {
    // The backup dialog on an instance, which is the state that proves the instance cannot be
    // asked anything when the page is on disk (`file://`, so there is no server behind it).
    slug: 'github-sync',
    modal: 'gitsync-title',
    mode: 'self-host',
    drive: async (page) => {
      await page.click('.heading .sync-button');
      await page.waitForSelector('.git-sync-modal');
      await settle(page, 300);
    },
    clip: '.git-sync-modal',
    expect: '.git-sync-modal .modal-action'
  },
  {
    // What the store's x asks before it deletes on an instance, which is the launcher's own
    // dialog rather than the browser's.
    slug: 'delete-confirm',
    modal: 'confirm-title',
    mode: 'self-host',
    server: true,
    drive: async (page, paneName) => {
      stub.addLith(`${paneName}.lith`, new Date('2026-09-16T09:00:00Z'), 12288);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.recent-row.remote-row .remove-remote');
      await page.click('.recent-row.remote-row .remove-remote');
      await page.waitForSelector('.confirm-modal');
      await settle(page, 300);
    },
    clip: '.confirm-modal',
    expect: '.confirm-modal .modal-action.danger'
  },
  {
    // What a rebuild asks before it drops what it cannot find: a cached Lith the store does not
    // hold, which search can find and nothing can open.
    slug: 'rebuild-orphan',
    modal: 'orphan-title',
    mode: 'self-host',
    server: true,
    seed: {
      caches: { 'search_cache_ghost.lith': cache([{ title: 'Ghost', text: 'a copy the server does not hold' }]) }
    },
    drive: async (page, paneName) => {
      stub.addLith(`${paneName}.lith`, new Date('2026-09-16T09:00:00Z'), 12288);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.recent-row.remote-row');
      await page.click('.reset-cache');
      await page.waitForSelector('.orphan-modal');
      await settle(page, 300);
    },
    clip: '.orphan-modal',
    expect: '.orphan-modal .modal-action.danger',
    verify: async (page) => {
      await assertFullBackupMark(page, '.orphan-modal');
    }
  },
  {
    // What the plain reset asks, and the shape where nothing is missing: every row still points
    // at its file. What a reset deletes is the copied wiki this device holds below a row, its
    // version history and any unsaved capture, and this list has no rebuild control to grow them
    // back, so the row is named with a download beside it before the list goes.
    slug: 'reset-warning',
    modal: 'reset-title',
    mode: 'tauri',
    seed: {
      recents: [diskRow('notes.lith')],
      caches: { 'search_cache_notes.lith': cache([{ title: 'A', text: 'note text' }]) },
      meta: { 'search_cache_meta_notes.lith': history() }
    },
    drive: async (page) => {
      await page.waitForSelector('.reset-cache');
      await page.click('.reset-cache');
      await page.waitForSelector('.reset-modal');
      await settle(page, 300);
    },
    clip: '.reset-modal',
    expect: '.reset-modal .modal-action.danger',
    verify: async (page) => {
      // The claim a picture cannot make: the row it lists is the one holding the copy, and the
      // way to keep that copy is on it.
      if ((await page.query('.reset-modal .recent-icon-button')).count !== 1) {
        throw new Error('the reset warning lists a row with no download beside it');
      }
      await assertFullBackupMark(page, '.reset-modal');
    }
  },
  {
    // Edits the launcher captured and never saw saved, asked about before the Lith mounts.
    slug: 'unsaved-edits',
    modal: 'dirty-title',
    storage: 'index-db',
    seed: {
      recents: [browserRow('notes.lith')],
      caches: { 'search_cache_notes.lith': cache([{ title: 'A', text: 'note text' }]) },
      meta: {
        'dirty_state_notes.lith': {
          ts: SAVED_AT,
          tiddlers: Array.from({ length: 10 }, (_, index) => ({
            title: `Scratch ${index + 1}`,
            text: `edit ${index + 1}`
          }))
        }
      }
    },
    drive: async (page) => {
      await page.click('.recent-row .recent-name');
      await page.waitForSelector('.dirty-modal');
      await settle(page, 300);
    },
    clip: '.dirty-modal',
    expect: '.dirty-tiddler-list li',
    // Three answers to one question, and only the last of them cannot be taken back: merging
    // folds the edits into the mount and deciding later leaves the question open, where
    // discarding clears the copy of them that exists nowhere else. The dialog is the one with
    // no × and no Cancel, so the cost has to be on the button, and which of the three buttons
    // it is on is what a picture cannot prove: a row of three warnings reads as a dead end
    // rather than as a choice, and a row of three ordinary ones hides the only one that
    // destroys something. So the red is read off the render, and the other two are read as
    // not red.
    verify: async (page) => {
      const looks = await page.evaluate(() => {
        const buttons = [...document.querySelectorAll('.dirty-modal .modal-action')];
        return buttons.map((node) => {
          const style = getComputedStyle(node);
          return {
            label: node.textContent.trim(),
            ink: style.color,
            border: style.borderTopColor,
            background: style.backgroundColor
          };
        });
      });
      if (looks.length !== 3) {
        throw new Error(
          `the unsaved-edits dialog draws ${looks.length} answers to a three-way question; it is the one dialog with no × and no Cancel, so the three are the whole of it`
        );
      }
      const labels = looks.map((button) => button.label).join(' / ');
      if (labels !== 'Recover edits / Decide later / Discard') {
        throw new Error(`the three answers read "${labels}", and the way out of the question is last`);
      }
      const [recover, later, discard] = looks;
      if (discard.ink !== 'rgb(224, 138, 122)' || discard.border !== 'rgb(224, 138, 122)') {
        throw new Error(
          `Discard is drawn in ${discard.ink} on a ${discard.border} border, and it is the answer that cannot be taken back`
        );
      }
      if (discard.background !== 'rgba(224, 138, 122, 0.12)') {
        throw new Error(`Discard's fill is ${discard.background}, and the destructive answers wear the danger wash`);
      }
      for (const [what, button] of [
        ['recovering the same edits', recover],
        ['deciding later', later]
      ]) {
        if (button.ink === 'rgb(224, 138, 122)') {
          throw new Error(`${what} is drawn in the same red as Discard, so the row reads as three warnings`);
        }
      }
    }
  },
  {
    // A Lith's own versions, which is the longest list the launcher draws and the one that has
    // to stay usable when there is no height to scroll in.
    slug: 'version-history',
    modal: 'history-title',
    seed: {
      recents: [handleRow('notes.lith'), handleRow('ideas.lith'), handleRow('recipes.lith')],
      caches: { 'search_cache_notes.lith': cache([{ title: 'A', text: 'note text' }]) },
      meta: { 'search_cache_meta_notes.lith': versionChain() }
    },
    drive: async (page) => {
      await page.click('.cache-history-button');
      await page.waitForSelector('.history-list li');
      await settle(page, 300);
    },
    clip: '.history-modal',
    expect: '.history-badge.delta'
  },
  {
    // The saved logins, opened: the longest list of rows in any dialog, and so the first one to
    // run out of height on a phone held sideways.
    slug: 'vault-manager',
    modal: 'vault-title',
    mode: 'tauri',
    seed: { bookmarks: BOOKMARKS },
    rust: {
      exists: true,
      pin: PIN,
      entries: [
        { origin: 'https://personal.lithic.uk', user: 'keeper' },
        { origin: 'https://www.foobar.com', user: 'keeper' }
      ],
      path: VAULT_PATH
    },
    drive: async (page) => {
      await openVaultManager(page);
      await typePin(page, '.vault-unlock-pin', PIN);
      await settle(page, 500);
    },
    clip: '.vault-modal',
    expect: '.vault-list li'
  },
  {
    // The offer an instance makes while it opens, before anything is typed: both answers, and
    // no PIN, because half of them write nothing.
    slug: 'login-offer',
    modal: 'credential-offer-title',
    mode: 'tauri',
    seed: { bookmarks: BOOKMARKS },
    rust: {
      exists: true,
      pin: PIN,
      entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }],
      path: VAULT_PATH,
      details: LOGIN_DETAILS
    },
    drive: async (page) => {
      await openBookmark(page, 'www.foobar.com');
      await page.waitForSelector('#credential-offer-title');
      await settle(page, 300);
    },
    clip: '.vault-modal',
    expect: '.credential-offer-pin'
  },
  {
    // The same dialog writing a first credential: a PIN being chosen rather than entered, so
    // both rows are drawn and the strength word is on the label line of the first one. It is
    // here at every viewport because the word is the last thing that has room on a phone.
    slug: 'login-offer-first-run',
    modal: 'credential-offer-title',
    mode: 'tauri',
    seed: { bookmarks: BOOKMARKS },
    rust: { exists: false, pin: PIN, entries: [], path: VAULT_PATH, details: LOGIN_DETAILS },
    drive: async (page) => {
      await openBookmark(page, 'www.foobar.com');
      await page.waitForSelector('#credential-offer-title');
      await typePin(page, '.credential-offer-pin', 'LITHIC');
      await settle(page, 400);
    },
    clip: '.vault-modal',
    expect: '.vault-band.average'
  },
  {
    // The inline title field, which is not a `.launcher-modal` at all: it is the action card
    // wearing a dialog, and the one dialog whose claim is its own `aria-label`.
    slug: 'new-lith-title',
    modal: 'Enter a title',
    drive: async (page) => {
      await page.evaluate(() => {
        [...document.querySelectorAll('button')].find((node) => node.textContent.includes('New Blank Lith')).click();
      });
      await page.waitForSelector('.new-lith-inline');
      await settle(page, 300);
    },
    clip: '.action-card',
    expect: '.new-lith-inline'
  },
  {
    // The browser-only store's own way out, and the one dialog in the launcher whose action is
    // gated by the work above it: that list is the only copy of those Liths, so Reset stays
    // disabled until every row has been downloaded or one full backup has been taken, and the
    // line under the list says how many are left. It is drawn at every viewport because the
    // list, that line and the action row are what have to fit on a phone.
    slug: 'instance-backup',
    modal: 'instance-backup-title',
    storage: 'index-db',
    seed: { recents: [browserRow('fallback.lith'), browserRow('second.lith'), browserRow('third.lith')] },
    drive: async (page) => {
      await page.click('.recent-foot .reset-cache');
      await page.waitForSelector('.instance-backup-modal');
      await settle(page, 300);
    },
    clip: '.instance-backup-modal',
    expect: '.instance-backup-modal',
    verify: async (page) => {
      // The gate itself, which the picture can only imply. Reset being pressable before the
      // copies are out is the one thing this dialog exists to prevent, so nothing in its action
      // row may be live, and the line that says what has to be downloaded first must be there.
      const live = await page.query('.instance-backup-modal .modal-actions .modal-action:not([disabled])');
      if (live.count !== 0) {
        throw new Error('Reset is live before every Lith in this store has been downloaded');
      }
      if ((await page.query('.instance-backup-gate')).count !== 1) {
        throw new Error('the dialog does not say what is left to download before Reset unlocks');
      }
    }
  },
  {
    /**
     * The same export on an instance this device cannot reach, which is the shape that has no
     * reset in it: the rows are the copies this device took, the export is offered exactly as
     * it is in the pane beside this one, and the action row and its gate line are gone.
     *
     * It is a state of its own rather than a second drive on the pane above because the two
     * differ by more than a control: that one is a store whose document is the browser's, and
     * this one is a server's list with the server out of reach.
     */
    slug: 'offline-backup',
    modal: 'instance-backup-title',
    mode: 'self-host',
    server: true,
    seed: { caches: OFFLINE_CACHES },
    drive: async (page) => {
      await goOffline(page);
      await page.click('.recent-foot .reset-cache');
      await page.waitForSelector('.instance-backup-modal');
      await settle(page, 300);
    },
    clip: '.instance-backup-modal',
    expect: '.instance-backup-modal',
    verify: async (page) => {
      // The missing half is the claim, and a picture of a dialog without a button in it is not
      // a check that the button is absent from the markup: something the eye cannot tell from
      // the other dialog's cropped edge is exactly what this catches.
      if ((await page.query('.instance-backup-modal .modal-actions')).count !== 0) {
        throw new Error('the offline dialog draws an action row, so this is not the shape with nothing to decide');
      }
      if ((await page.query('.instance-backup-gate')).count !== 0) {
        throw new Error('the offline dialog says what unlocks a reset it does not draw');
      }
      await assertFullBackupMark(page, '.instance-backup-modal');
    }
  }
];

/**
 * The three sheets those states are laid out on, one per viewport.
 *
 * A sheet per viewport rather than per dialog, because the question a person asks of a deck is
 * "does this hold on the device I am looking at", and 12 dialogs side by side at one width
 * answers it in one look. The pane numbers are allocated in blocks (`820`, `835`, `850`) so the
 * reading order of the deck survives the next state being added in the middle of a sheet.
 */
const DIALOG_SHEETS = [
  { id: 'dialogs-phone', view: 'phone', from: 820, title: 'Every dialog on a phone — 390 by 800' },
  { id: 'dialogs-landscape', view: 'landscape', from: 835, title: 'Every dialog on a sideways phone — 844 by 390' },
  { id: 'dialogs-desktop', view: 'wide', from: 850, title: 'Every dialog on a desktop window — 1000 by 820' }
].map((preset) => ({
  id: preset.id,
  title: preset.title,
  tile: '3x',
  panes: DIALOG_STATES.map((state, index) => {
    const name = `${preset.from + index}-${state.slug}`;
    return {
      name,
      view: preset.view,
      modal: state.modal,
      ...(state.mode ? { mode: state.mode } : {}),
      ...(state.rust ? { rust: state.rust } : {}),
      ...(state.seed ? { seed: state.seed } : {}),
      ...(state.storage ? { storage: state.storage } : {}),
      ...(state.server ? { server: state.server } : {}),
      // A state that asserts something about itself. It is here for the gated dialog below, where
      // a picture of a disabled button is not a check that the button is disabled.
      ...(state.verify ? { verify: state.verify } : {}),
      drive: (page) => state.drive(page, name),
      clip: state.clip,
      expect: state.expect
    };
  })
}));

const SHEETS = [
  {
    id: 'launcher-phone',
    title: 'Launcher, phone',
    tile: '4x',
    panes: [
      {
        name: '010-webapp-empty',
        view: 'phone',
        expect: '.action-pair',
        verify: async (page) => {
          const empty = await page.query('.recent-section-empty');
          if (empty.count !== 1) throw new Error('the empty placeholder element should exist on the page');
          if (empty.visibleCount) throw new Error('the empty placeholder must be hidden in portrait');
          if ((await page.query('.recent-section-empty .empty')).count !== 1) {
            throw new Error('the hidden empty placeholder must keep its copy for landscape');
          }
        }
      },
      {
        name: '020-webapp-recents',
        view: 'phone',
        seed: {
          // The second row's name is longer than a phone's list is wide, so the sheet shows
          // what a title that cannot fit looks like: cut, with the extension kept and a `~`
          // in front of it (see `fitRecentNames`), never running under the buttons.
          recents: [
            handleRow('notes.lith'),
            handleRow('personal-diary-of-a-very-long-winter-in-the-north.lith'),
            handleRow('ideas.lith'),
            handleRow('recipes.lith')
          ],
          caches: { 'search_cache_notes.lith': cache([{ title: 'A', text: 'note text' }]) },
          meta: { 'search_cache_meta_notes.lith': history() }
        },
        expect: '.recent-row'
      },
      {
        name: '030-webapp-scrolling',
        view: 'phone',
        seed: { recents: Array.from({ length: 20 }, (_, index) => handleRow(`overflow-${index}.lith`)) },
        expect: '.recent-row'
      },
      {
        name: '040-fallback-marked',
        view: 'phone',
        storage: 'index-db',
        seed: {
          recents: [browserRow('fallback.lith'), browserRow('second.lith'), browserRow('third.lith')],
          caches: { 'search_cache_fallback.lith': cache([{ title: 'A', text: 'text' }]) },
          meta: { 'search_cache_meta_fallback.lith': history() }
        },
        expect: '.cache-history-button.modified'
      },
      {
        name: '050-fallback-no-matches',
        view: 'phone',
        storage: 'index-db',
        seed: { recents: [browserRow('fallback.lith')] },
        drive: async (page) => {
          await page.type('input[aria-label="Search recent Liths"]', 'zzz');
          await settle(page, 400);
        },
        expect: '.recent-list .empty'
      },
      {
        name: '060-new-lith-entry',
        view: 'phone',
        modal: 'Enter a title',
        drive: async (page) => {
          await page.evaluate(() => {
            [...document.querySelectorAll('button')].find((node) => node.textContent.includes('New Blank Lith')).click();
          });
          await page.waitForSelector('.new-lith-inline');
        },
        expect: '.new-lith-inline'
      },
      {
        name: '070-new-lith-taken',
        view: 'phone',
        modal: 'Enter a title',
        seed: { recents: [handleRow('notes.lith')] },
        drive: async (page) => {
          await page.evaluate(() => {
            [...document.querySelectorAll('button')].find((node) => node.textContent.includes('New Blank Lith')).click();
          });
          await page.waitForSelector('.new-lith-inline');
          await page.type('input[aria-label="Lith file name"]', 'notes.lith');
          await settle(page, 300);
        },
        expect: '.new-lith-warn'
      },
      {
        // The icon picker at the width where it is hardest to satisfy: the curated 25 choices
        // make five rows of five, all visible on a phone. The instance carries 📚, a member of
        // that shortlist, so its saved choice is highlighted in place. The dialog is left
        // uncropped because a crop cannot show it running past the bottom of the screen, which
        // is the layout this pane exists to review. The smoke test separately covers the older
        // off-list icon: it stays previewed without becoming a grid choice.
        name: '080-instance-icon',
        view: 'phone',
        mode: 'self-host',
        server: true,
        drive: async (page) => {
          stub.addFile('favicon.conf', '📚');
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForFunction(() => document.querySelector('.brand-emoji')?.textContent.trim() === '📚');
          await page.click('.brand-icon-wrap.pickable');
          await page.waitForSelector('.emoji-modal');
          await settle(page, 300);
        },
        expect: '.emoji-btn.selected'
      },
      {
        // Offline mode at the width where it costs the most: the line above the list takes
        // a row's worth of screen off a phone, and the amber rows below it are the reason
        // the trade is worth taking — they are the only Liths that can be opened at all.
        // The page itself arrived over http from the stand-in instance, so what the network
        // going away leaves behind is a launcher that really was somebody's instance — and
        // the copies in its rows are the only ones it can still open.
        name: '090-offline-cached',
        view: 'phone',
        mode: 'self-host',
        server: true,
        seed: { caches: OFFLINE_CACHES },
        drive: goOffline,
        expect: '.offline-banner'
      },
      {
        // The instance's own store at the width the panel's foot row has to live in. This
        // is the pane the phone layout's dead space showed up in: the window's corners are
        // still reserved for the footer band at this width, and on an instance there is
        // nothing in them — no Github link, and an install offer only when the browser
        // makes one — so the reservation is height the panel could have had. The rebuild
        // control is the panel's last element in every case, so it is where that shows.
        name: '095-instance-store-phone',
        view: 'phone',
        mode: 'self-host',
        server: true,
        drive: async (page) => {
          // Names of its own: the store is one per run and every pane adds to it, so a
          // pane that planted the same Lith twice would be a store with two entries under
          // one name — which no filesystem can be, and which the list draws as a duplicate
          // key. (Pane 251 is the wide picture of this same store.)
          stub.addLith('phone-store-notes.lith', new Date('2026-09-20T09:00:00Z'), 48000);
          stub.addLith('phone-store-recipe.lith', new Date('2026-09-18T09:00:00Z'), 1_678_000);
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForSelector('.recent-row.remote-row .remove-remote');
          await settle(page, 300);
        },
        expect: '.reset-cache'
      },
      {
        /*
         * The queued-imports window at the width that decides its shape, in the state a phone
         * opens it in. A phone and a sideways phone start FOLDED, because `pendingCollapsed`
         * starts from the phone's own media query (`phonePanelQuery` in App.svelte), and this is
         * why: the list is what covers the corner New Blank Lith and Mount a Lith sit in, and the
         * bar is one row that leaves them reachable. The pair of panes on each sheet is the two
         * states of that trade, in the same order everywhere, folded first.
         *
         * Reached by a drop, which is the route to this window that exists at EVERY width: the
         * panel beside a cached row that pane 271 fills the queue through is `display: none` below
         * 950px, so this window had no way onto a sheet at all until now.
         */
        name: '096-queued-imports-folded',
        view: 'phone',
        drive: async (page) => {
          await dropQueuedNotes(page, QUEUED_NOTES);
          await setPendingFold(page, true);
        },
        modal: 'Pending imports',
        expect: '.pending-imports.collapsed',
        verify: assertQueuedWindow({ folded: true })
      },
      {
        /*
         * The same window unfolded, holding the three notes the drop carried. This is what the
         * fold gives back to a phone: the whole list at full height, over the corner the actions
         * are in, with the rows being everything a person is deciding about before the mount.
         */
        name: '097-queued-imports-open',
        view: 'phone',
        drive: async (page) => {
          await dropQueuedNotes(page, QUEUED_NOTES);
          await setPendingFold(page, false);
        },
        modal: 'Pending imports',
        expect: '.pending-imports:not(.collapsed)',
        verify: assertQueuedWindow({ folded: false })
      }
    ]
  },
  {
    /*
     * The sideways phone, which is a layout of its own rather than a narrow window: the page
     * turns into two columns, the action card takes the reset control as its last button, and
     * the header band is the row that gives when the height is tight.
     *
     * It has panes for the reason every other sheet does, and one of its own: the trigger is the
     * window's HEIGHT, so the states below cannot be reached by a viewport anyone would think to
     * shoot on the phone sheet, and until this existed the layout was reviewed by hand each time
     * it changed. Each picture is here for something a person reads at a glance: the reset control
     * sitting inside the card at the same height and the same inset as the buttons above it (`110`),
     * the empty list in its own right column (`100`), that same card while a title is being typed
     * (`120`), the card ending in the browser-only store's own gated control (`130`), and the
     * offline notice under the title in an instance that cannot be reached, which is the one
     * card here with nothing under it at all (`140`).
     *
     * The two states of the left column are also asserted, because they are the same card and a
     * pane that only photographed one of them could not tell: `assertLandscapeCard` holds the
     * label column the three controls share, the reset control as the card's own last button, the
     * title band's quarter of the column that every row under it is sized against, and the recent
     * rows being the height of the card's own buttons. In `100` it holds the disabled search box
     * and reset control that stand in the rows a first Lith will fill. Those two are what keeps the header band from being a row taller in the empty state, so
     * the mark and the title do not drop 17px the moment anything is added to the list.
     * The list's bottom edge is the last thing to check in any of them: it has to end level with
     * the card, inside the window, with a browser's own bar over the top of the page.
     */
    id: 'launcher-landscape',
    title: 'Launcher, phone landscape',
    tile: '2x',
    panes: [
      {
        name: '100-webapp-empty',
        view: 'landscape',
        expect: '.recent-list-empty',
        verify: async (page) => {
          // The section itself is `display: contents` here, so it has no box to measure: the
          // panel it lets through is the element that has to be on screen.
          if ((await page.query('.recent-list-empty')).visibleCount !== 1) {
            throw new Error('the empty placeholder should be visible in phone landscape');
          }
          if ((await page.query('.recent-row')).count) throw new Error('the empty placeholder must not replace recent rows');
          if ((await page.query('.github-link')).visibleCount) throw new Error('the GitHub button must be hidden in the empty landscape view');
          // The left column is whole here, which is the point of the placeholders: the search
          // box and the reset control stand in the rows the first Lith will fill, disabled, so
          // the card and the header band above it are the shape the populated pane photographs.
          await assertLandscapeCard(page, { placeholder: true });
        }
      },
      {
        name: '110-webapp-recents',
        view: 'landscape',
        seed: {
          recents: [handleRow('notes.lith'), handleRow('ideas.lith'), handleRow('recipes.lith')],
          caches: { 'search_cache_notes.lith': cache([{ title: 'A', text: 'note text' }]) },
          meta: { 'search_cache_meta_notes.lith': history() }
        },
        expect: '.recent-row',
        verify: async (page) => {
          if ((await page.query('.recent-list-empty')).count) {
            throw new Error('recent entries must not render the empty placeholder');
          }
          await assertLandscapeCard(page);
          if ((await page.query('.github-link')).visibleCount) throw new Error('the GitHub button must be hidden in the populated landscape view');
        }
      },
      {
        // The inline title field is the state the card's geometry is least like its own, and the
        // one where two of its three controls leave: the field takes the row to itself, so the
        // mount button and the bookmark tile stand down (see the landscape block in styles.css),
        // and what is left is the field above the reset control. The card's own box is the fact
        // the rest of the left column is built on, because it is stretched over the foot row
        // whose 90px of top margin is the height of the two rows it no longer has. The room the
        // field keeps clear of the reset control is the thing that was wrong, so it is asserted
        // here, along with the control still ending inside the card's own bottom edge: that the
        // two buttons come back when the dialog closes belongs to the smoke test, which can drive
        // the row at more than one width rather than only photographing this one.
        name: '120-new-lith-entry',
        view: 'landscape',
        modal: 'Enter a title',
        seed: { recents: [handleRow('notes.lith')] },
        drive: async (page) => {
          await page.evaluate(() => {
            [...document.querySelectorAll('button')].find((node) => node.textContent.includes('New Blank Lith')).click();
          });
          await page.waitForSelector('.new-lith-inline');
        },
        expect: '.new-lith-inline',
        verify: async (page) => {
          if ((await page.query('.mount-button')).visibleCount) {
            throw new Error('the mount button has to stand down while a title is being typed');
          }
          if ((await page.query('.bookmark-button')).visibleCount) {
            throw new Error('...and the bookmark tile with it, which reaches the same vault from the same row');
          }
        // Read as boxes, and read from the state this pane photographs: the field is the row
        // that grows while that dialog is up (its own input is taller than the rows it keeps
        // company with), which is the room that used to push the mount button under it through
        // the reset control. The reset control is the card's own last row rather than a control
        // that happens to be near it, so the same 9px inset from the card's bottom edge the two
        // buttons keep from its top is read here as well.
          const typed = await page.evaluate(() => {
            const box = (selector) => {
              const node = document.querySelector(selector);
              if (!node) return null;
              const rect = node.getBoundingClientRect();
              return { top: rect.top, bottom: rect.bottom, height: rect.height };
            };
            return {
              card: box('.action-card'),
              field: box('.new-lith-inline'),
              reset: box('.recent-foot .reset-cache')
            };
          });
          if (!typed.card || !typed.field || !typed.reset) {
            throw new Error('the landscape card could not be measured while a title is being typed');
          }
          const clearance = typed.reset.top - typed.field.bottom;
          if (clearance < 2) {
            throw new Error(`the field ends ${clearance.toFixed(1)}px from the reset control, so the two overlap`);
          }
          const inset = typed.card.bottom - typed.reset.bottom;
          if (inset < 0 || inset > 10) {
            throw new Error(`the reset control ends ${inset.toFixed(1)}px inside the card's bottom edge, which is not the card's own row`);
          }
        }
      },
      {
        // The browser-only store's own last button: that list is the only copy of anything on
        // the device, so a plain Reset would take every Lith with it and a rebuild would offer
        // to re-read a list no disk holds. It opens the gated dialog instead (the dialog sheets
        // draw that state as `832-instance-backup`), and which of the three shapes this store
        // got is a fact about the label, which is what makes it worth a picture.
        name: '130-fallback-own-control',
        view: 'landscape',
        storage: 'index-db',
        seed: {
          recents: [browserRow('fallback.lith'), browserRow('second.lith'), browserRow('third.lith')],
          caches: { 'search_cache_fallback.lith': cache([{ title: 'A', text: 'text' }]) },
          meta: { 'search_cache_meta_fallback.lith': history() }
        },
        expect: '.recent-row',
        verify: async (page) => {
          // This card is the three-row one every landscape state draws, so the quarter above
          // describes it and the heading band is not what gives here. What this pane adds is
          // which control the third row holds; the level ends and the one row height are
          // asserted here rather than left to the picture, as they are in every state.
          const measured = await page.evaluate(() => {
            const box = (selector) => {
              const node = document.querySelector(selector);
              if (!node) return null;
              const rect = node.getBoundingClientRect();
              return { bottom: rect.bottom, height: rect.height };
            };
            const control = document.querySelector('.recent-foot .reset-cache');
            return {
              card: box('.action-card'),
              panelBottom: box('.recent-list, .recent-list-empty')?.bottom ?? null,
              button: box('.new-blank-button'),
              row: box('.recent-row'),
              controlCount: document.querySelectorAll('.recent-foot .reset-cache').length,
              controlLabel: control ? control.textContent.trim() : '',
              controlDisabled: control ? control.disabled : true
            };
          });
          // One control, and it is the backup one. Both halves are the safety claim: a
          // `Reset Recents` here is a button that deletes the only copy of every Lith on the
          // device, and a rebuild control is an offer to re-read a list nothing on disk holds.
          if (measured.controlCount !== 1) {
            throw new Error(
              `the browser-only store draws ${measured.controlCount} controls under its card, and this store owns exactly one`
            );
          }
          if (measured.controlLabel !== 'Backup & Reset Recents') {
            throw new Error(
              `the browser-only store's control reads "${measured.controlLabel}"; the control this store owns is the one that writes every Lith out before it forgets any`
            );
          }
          if (measured.controlDisabled) {
            throw new Error(
              'the browser-only store has rows on screen and its own control is disabled, so nothing in this store can be backed up'
            );
          }
          if (!measured.card || !measured.button || !measured.row) {
            throw new Error('the fallback landscape card could not be measured');
          }
          if (Math.abs(measured.row.height - measured.button.height) > 1) {
            throw new Error(
              `a recent row is ${measured.row.height.toFixed(1)}px tall beside the card's ${measured.button.height.toFixed(1)}px rows`
            );
          }
          assertColumnsLevel(measured);
        }
      },
      {
        /*
         * The mode notice on the layout that used to draw it worst. This is a cached
         * self-host launcher whose instance cannot be reached, which is the one state whose
         * whole list has changed under the reader, and the one line that says so has to be
         * beside the title rather than at the foot of the window.
         *
         * It shares the heading's own row here (see `.heading-band` in styles.css), which is
         * a claim a picture can make but not prove: the notice could be the bottom strip it
         * used to be and still look like a notice. So the geometry is asserted — under the
         * title, inside the left column, above the search box, and nothing pushed off the
         * bottom of a window this short.
         */
        name: '140-offline-cached',
        view: 'landscape',
        mode: 'self-host',
        server: true,
        seed: { caches: OFFLINE_CACHES },
        drive: goOffline,
        expect: '.offline-banner',
        verify: async (page) => {
          // The banner is what `expect` waits for, but the search box and the rows are read from the
          // device's cache after it, so they can land a beat later. Wait for the boxes this pane
          // measures rather than reading them before they exist; the checks below are unchanged.
          await page.evaluate(
            () =>
              new Promise((done, fail) => {
                const started = Date.now();
                const tick = () => {
                  if (['.heading h1', '.brand-icon-wrap', '.offline-banner', '.offline-banner-copy', '.recent-search-wrap', '.action-card', '.recent-list'].every((selector) => document.querySelector(selector))) return done();
                  if (Date.now() - started > 8000) {
                    const missing = ['.heading h1', '.brand-icon-wrap', '.offline-banner', '.offline-banner-copy', '.recent-search-wrap', '.action-card', '.recent-list'].filter((selector) => !document.querySelector(selector));
                    return fail(new Error(`the offline landscape state never drew ${missing.join(', ')}`));
                  }
                  setTimeout(tick, 100);
                };
                tick();
              })
          );
          const measured = await page.evaluate(() => {
            const box = (selector) => {
              const node = document.querySelector(selector);
              if (!node) return null;
              const rect = node.getBoundingClientRect();
              return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
            };
            // The floors the band is laid out from, as the page computes them: the heading's box
            // and the mark's own minimum. Read rather than assumed, because it is a floor and not
            // a size, and see the check below for what it is asserted for.
            const minHeight = (selector) => {
              const node = document.querySelector(selector);
              if (!node) return null;
              return Number.parseFloat(getComputedStyle(node).minHeight) || 0;
            };
            return {
              title: box('.heading h1'),
              brand: box('.brand-icon-wrap'),
              banner: box('.offline-banner'),
              copy: box('.offline-banner-copy'),
              search: box('.recent-search-wrap'),
              headingMinHeight: minHeight('.heading'),
              markMinHeight: minHeight('.brand-icon-wrap'),
              card: box('.action-card'),
              list: box('.recent-list'),
              windowHeight: window.innerHeight,
              documentHeight: document.documentElement.scrollHeight,
              offlineRows: document.querySelectorAll('.recent-row.offline-row').length,
              marks: document.querySelectorAll('.recent-row.offline-row .cache-history-button.modified').length,
              controls: document.querySelectorAll('.recent-foot .reset-cache').length,
              controlLabel: document.querySelector('.recent-foot .reset-cache')?.textContent?.trim() ?? '',
              controlDisabled: document.querySelector('.recent-foot .reset-cache')?.disabled ?? true
            };
          });
          if (
            !measured.title ||
            !measured.brand ||
            !measured.banner ||
            !measured.copy ||
            !measured.search ||
            !measured.card ||
            !measured.list ||
            measured.headingMinHeight === null ||
            measured.markMinHeight === null
          ) {
            throw new Error('the offline landscape state did not draw the boxes this pane asserts on');
          }
          if (measured.banner.top < measured.title.bottom) {
            throw new Error(
              `the notice starts at ${measured.banner.top.toFixed(1)}px, above the title's own bottom at ${measured.title.bottom.toFixed(1)}px`
            );
          }
          // The mark is the other thing the band is short of room for, and the row that gives is
          // the band rather than the icon: a mark drawn over the notice's top line (measured at
          // 880 by 360: 6px in, 16px in at 950 by 320) is what this state looked like before the
          // notice took the smaller sizes above. Both are asserted here rather than only the box
          // that moved, because it is the mark's floor that the notice measures itself against.
          if (measured.brand.bottom > measured.banner.top + 0.5) {
            throw new Error(
              `the mark ends at ${measured.brand.bottom.toFixed(1)}px, over the notice that starts at ${measured.banner.top.toFixed(1)}px`
            );
          }
          // And that collision is only reachable below this pane's own window, so the floor that
          // makes it unreachable is asserted as a floor: the heading may never be allowed to be
          // shorter than the mark it holds, which is how the mark came to spill instead of the
          // notice giving. The heading's floor has to cover the mark plus the inset and rule that
          // sit inside its box, so compare against the mark's own minimum and not a sum of them.
          if (measured.headingMinHeight < measured.markMinHeight) {
            throw new Error(
              `the heading's floor is ${measured.headingMinHeight}px and the mark asks for ${measured.markMinHeight}px, so a window shorter than this one draws the mark over the notice`
            );
          }
          // And the notice's own two lines stay inside it: shrinking the banner is only a fix if
          // the sentence it carries moves with it rather than being squeezed into the box.
          if (measured.copy.bottom > measured.banner.bottom + 0.5) {
            throw new Error(
              `the notice's copy ends at ${measured.copy.bottom.toFixed(1)}px, past the notice's own bottom at ${measured.banner.bottom.toFixed(1)}px`
            );
          }
          if (measured.banner.bottom > measured.search.top) {
            throw new Error(
              `the notice ends at ${measured.banner.bottom.toFixed(1)}px, past the search box at ${measured.search.top.toFixed(1)}px`
            );
          }
          if (measured.banner.right > measured.list.left) {
            throw new Error(
              `the notice reaches ${measured.banner.right.toFixed(1)}px, into the list column at ${measured.list.left.toFixed(1)}px`
            );
          }
          if (measured.documentHeight > measured.windowHeight) {
            throw new Error(
              `the page is ${measured.documentHeight}px tall in a ${measured.windowHeight}px window, so the notice pushed something off the bottom`
            );
          }
          if (measured.card.bottom > measured.windowHeight) {
            throw new Error(`the card's foot is at ${measured.card.bottom.toFixed(1)}px, outside the window`);
          }
          if (measured.offlineRows === 0) {
            throw new Error('the notice is drawn over no offline rows, so this is not the state it explains');
          }
          if (measured.marks !== measured.offlineRows) {
            throw new Error(`only ${measured.marks} of ${measured.offlineRows} offline rows carry the local-only mark`);
          }
          // The control this state owns, and the two it does not: no rebuild, because
          // re-reading the instance is the thing that just failed, and no reset, because the
          // shelves are the instance's and not this device's. So what stands under the card is
          // the export of the copies this device still holds, which is one row like every other
          // landscape state's card and leaves the two columns level.
          if (measured.controls !== 1) {
            throw new Error(
              `the offline card draws ${measured.controls} controls under it, and this state owns exactly one`
            );
          }
          if (measured.controlLabel !== 'Backup Recents') {
            throw new Error(
              `the offline card's control reads "${measured.controlLabel}"; this state exports the copies this device holds and clears nothing`
            );
          }
          if (measured.controlDisabled) {
            throw new Error(
              'the offline launcher has rows on screen and its export control is disabled, so nothing it holds can be written out'
            );
          }
          assertColumnsLevel({ card: measured.card, panelBottom: measured.list.bottom });
        }
      },
      {
        /*
         * The window on a window 390 tall, folded, which is where the fold earns its place twice
         * over: there is less room than a phone portrait has, and the list would cover the action
         * card rather than a corner of a long page. Every landscape pane here asserts its card's
         * own geometry for the same reason, and this one is the state that keeps the two columns
         * and the controls in them reachable.
         */
        name: '141-queued-imports-folded',
        view: 'landscape',
        drive: async (page) => {
          await dropQueuedNotes(page, QUEUED_NOTES);
          await setPendingFold(page, true);
        },
        modal: 'Pending imports',
        expect: '.pending-imports.collapsed',
        verify: assertQueuedWindow({ folded: true })
      },
      {
        /*
         * The same window unfolded on that short page, which is the state a sideways phone has to
         * fold away for itself: the list is drawn at its own height over the corner, and the
         * three rows are what the fold was hiding.
         */
        name: '142-queued-imports-open',
        view: 'landscape',
        drive: async (page) => {
          await dropQueuedNotes(page, QUEUED_NOTES);
          await setPendingFold(page, false);
        },
        modal: 'Pending imports',
        expect: '.pending-imports:not(.collapsed)',
        verify: assertQueuedWindow({ folded: false })
      }
    ]
  },
  {
    id: 'launcher-desktop',
    title: 'Launcher, desktop',
    tile: '3x',
    panes: [
      {
        name: '210-webapp-empty',
        view: 'wide',
        expect: '.action-pair',
        verify: async (page) => {
          if ((await page.query('.recent-list-empty')).visibleCount) {
            throw new Error('the empty placeholder must stay hidden in desktop mode');
          }
        }
      },
      {
        name: '220-webapp-recents',
        view: 'wide',
        seed: {
          // The same long name the phone sheet draws, at the width this layout has: the cut
          // lands further along because the row is measured rather than assumed.
          recents: [
            handleRow('notes.lith'),
            handleRow('personal-diary-of-a-very-long-winter-in-the-north.lith'),
            handleRow('ideas.lith')
          ],
          caches: { 'search_cache_notes.lith': cache([{ title: 'A', text: 'note text' }]) },
          meta: { 'search_cache_meta_notes.lith': history(), 'search_cache_meta_ideas.lith': history() }
        },
        expect: '.history-download-icon'
      },
      {
        name: '230-webapp-cached-search',
        view: 'wide',
        seed: {
          recents: [handleRow('notes.lith')],
          caches: {
            'search_cache_archive.lith': cachedArchive
          }
        },
        drive: async (page) => {
          await page.type('input[aria-label="Search recent Liths"]', 'distinctive');
          await settle(page, 500);
        },
        expect: '.cache-preview'
      },
      {
        // The same cache, asked for by the note's name: the title is content, so it
        // matches, and its mark is the install button's blue rather than the amber
        // the body context uses. The stamps are the same fixture's `created`,
        // `modified` and `type`, none of which is searchable surface.
        name: '231-webapp-title-match',
        view: 'wide',
        seed: {
          recents: [handleRow('notes.lith')],
          caches: {
            'search_cache_archive.lith': cachedArchive
          }
        },
        drive: async (page) => {
          await page.type('input[aria-label="Search recent Liths"]', 'Archive');
          await settle(page, 500);
        },
        expect: '.cache-preview-title-mark'
      },
      {
        name: '240-fallback-marked',
        view: 'wide',
        storage: 'index-db',
        seed: {
          recents: [browserRow('fallback.lith'), browserRow('second.lith')],
          caches: { 'search_cache_fallback.lith': cache([{ title: 'A', text: 'text' }]) },
          meta: { 'search_cache_meta_fallback.lith': history() }
        },
        expect: '.cache-history-button.modified'
      },
      {
        // Honest about what this is: no server is reachable over `file://`, so this is the
        // self-host *chrome* — no bookmark tile, the mark as a live control — and, since the
        // List read can only fail here, offline mode with nothing cached for it to list. The
        // panes that shoot that state with copies to show are 090 and 270.
        name: '250-self-host-chrome',
        view: 'wide',
        mode: 'self-host',
        expect: '.recent-section'
      },
      {
        // The instance's store, rows and all — the one list in the launcher whose rows are
        // files on a server, and so the one list where a row's × deletes something for
        // everybody. Shot through the stand-in: over `file://` there is no store to list,
        // which is why the pane above is chrome and nothing else.
        name: '251-instance-store',
        view: 'wide',
        mode: 'self-host',
        server: true,
        drive: async (page) => {
          // Sizes, because that is what a row draws beside a name: the store reports them
          // and the date it last touched the file is the one fact a reader already knows.
          stub.addLith('keeper-notes.lith', new Date('2026-09-20T09:00:00Z'), 48000);
          stub.addLith('scratchpad.lith', new Date('2026-09-18T09:00:00Z'), 1_678_000);
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForSelector('.recent-row.remote-row .remove-remote');
          await settle(page, 300);
        },
        expect: '.recent-row.remote-row .remove-remote'
      },
      {
        // The icon the instance is known by, drawn in a browser that never picked one: the
        // choice lives in the store, so this mark is the instance's rather than this
        // profile's. Seeded through the stand-in, because over `file://` there is no store
        // to inherit it from.
        name: '252-instance-icon-inherited',
        view: 'wide',
        mode: 'self-host',
        server: true,
        drive: async (page) => {
          stub.addFile('favicon.conf', '📚');
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForFunction(() => document.querySelector('.brand-emoji')?.textContent.trim() === '📚');
          await settle(page, 300);
        },
        expect: '.brand-emoji'
      },
      {
        // The one fact about a Lith in a store that only this client can tell you: what
        // *it* has read of that Lith, and when. Same control, same place and the same
        // meaning as on the desktop app's own rows, drawn only where there are versions
        // behind it — so the store is seeded with the record a rebuild on this machine
        // would have written (see the `instance-notes` row against the bare ones around
        // it, which are Liths this client has never read).
        name: '253-instance-row-history',
        view: 'wide',
        mode: 'self-host',
        server: true,
        seed: {
          caches: { 'search_cache_instance-notes.lith': cache([{ title: 'A', text: 'note text' }]) },
          meta: { 'search_cache_meta_instance-notes.lith': history() }
        },
        drive: async (page) => {
          stub.addLith('instance-notes.lith', new Date('2026-09-20T09:00:00Z'), 48000);
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForSelector('.recent-row.remote-row .cache-history-button');
          await settle(page, 300);
        },
        clip: '.recent-section',
        expect: '.recent-row.remote-row .cache-history-button'
      },
      {
        // The characters a query landed on, inside the row's own title: the answer to
        // "why is this row here", drawn where the user typed it. Two of the store's
        // Liths carry the query and one does not, so the pane shows both halves of the
        // rule at once — a row that matches reads as an answer, and a row that only
        // matched by its `.lith` suffix would not be here at all
        // (see `name-match` and the search leg of the puppeteer suite).
        name: '254-instance-name-match',
        view: 'wide',
        mode: 'self-host',
        server: true,
        drive: async (page) => {
          stub.addLith('launcher_scratchpad.lith', new Date('2026-09-20T09:00:00Z'), 12288);
          stub.addLith('lithography.lith', new Date('2026-09-19T09:00:00Z'), 4096);
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForSelector('.recent-row.remote-row .recent-name');
          await page.type('input.recent-search', 'scr');
          await page.waitForSelector('.recent-row.remote-row mark.name-match');
          await settle(page, 300);
        },
        clip: '.recent-section',
        expect: '.recent-row.remote-row mark.name-match'
      },
      {
        name: '260-tauri-bookmark-keys',
        view: 'wide',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: {
          exists: true,
          pin: PIN,
          entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }]
        },
        drive: async (page) => {
          await page.waitForSelector('.bookmark-row .vault-row-button');
          await settle(page, 300);
        },
        expect: '.vault-row-button'
      },
      {
        // A hit from another instance's own cache, standing beside the bookmark row that
        // leads to it: the same panel, in the same place, with the same marked preview a
        // match inside one of this device's own Liths gets. One hit per instance is the
        // whole of it — this search orients, and the instance's own launcher is where the
        // rest of the matches are read.
        name: '261-instance-hit-search',
        view: 'wide',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: {
          exists: true,
          pin: PIN,
          entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }]
        },
        drive: async (page) => {
          await page.type('input[aria-label="Search recent Liths"]', 'Archive');
          await settle(page, 600);
        },
        expect: '.bookmark-row .cache-preview mark.cache-preview-title-mark'
      },
      {
        // The address itself, marked by the query that listed it: the row is here because of
        // those characters, so those characters are what the row shows, the same way a Lith's
        // own name answers the search that found it. The rule is the same one; what differs is
        // that nothing in an address is an extension, so the whole value is markable.
        name: '262-bookmark-address-match',
        view: 'wide',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: { exists: true, pin: PIN },
        drive: async (page) => {
          await page.type('input[aria-label="Search recent Liths"]', 'lithic');
          await page.waitForSelector('.bookmark-row mark.name-match');
          await settle(page, 300);
        },
        clip: '.recent-section',
        expect: '.bookmark-row mark.name-match'
      },
      {
        // The one mark a row can carry, on the state that is not a fault: a Lith in a
        // folder no backup covers, beside one that is covered. Same icon as an unsaved
        // or browser-only row — the history control with an exclamation where the clock
        // hands sit, in yellow — because all three are answered by the dialog it opens.
        name: '263-not-backed-up-mark',
        view: 'wide',
        mode: 'tauri',
        rust: {
          exists: false,
          pin: PIN,
          entries: [],
          path: VAULT_PATH,
          syncCoverage: { 'D:\\archive\\archive.lith': 'D:\\archive' }
        },
        seed: {
          recents: [diskRow('notes.lith'), diskRow('archive.lith', 'D:\\archive')],
          caches: { 'search_cache_notes.lith': cache([{ title: 'A', text: 'note text' }]) },
          meta: { 'search_cache_meta_notes.lith': history() }
        },
        drive: async (page) => {
          await page.waitForSelector('.cache-history-button.modified .history-icon-mark');
          await settle(page, 300);
        },
        expect: '.cache-history-button.modified'
      },
      {
        // The same state at the width the footer leaves, which is where the sizes, the
        // read-only marks and the sentence above them are all readable at once. The list
        // is this device's copies of the instance's own three Liths: what the server's
        // rows look like is pane 251, and the difference between the two pictures is the
        // whole of the mode.
        name: '270-offline-cached',
        view: 'wide',
        mode: 'self-host',
        server: true,
        seed: { caches: OFFLINE_CACHES },
        drive: goOffline,
        expect: '.offline-banner'
      },
      {
        // The window that queues imports, and a state that has ONE width rather than three:
        // it is filled by the panel a cached body match draws beside a row, and that panel is
        // `display: none` below 950px (`launcher-ui/src/styles.css`, the `max-width: 950px`
        // block), so a phone and a sideways phone have no route to this window through the
        // gesture at all. Shot where it can be reached, cropped to itself: at this width the
        // corner is a corner, and the window is a small box in it. The window's own two states
        // at all three widths are panes 096, 097, 141, 142, 272 and 273, which reach it by a
        // drop; this pane is the other route, and the only picture of the panel that fills it.
        name: '271-instance-pending-imports',
        view: 'wide',
        mode: 'self-host',
        server: true,
        drive: (page) => queuePendingImport(page, 'desktop-pending-note.lith'),
        modal: 'Pending imports',
        clip: '.pending-imports',
        expect: '.pending-imports li'
      },
      {
        /*
         * The same window at a desktop width in the state a phone has to ask for, which is the
         * other half of the fold's rule: nothing here is folded until the phone's own media query
         * says so, and a desktop is given the list. Drawn folded here so the pair reads in the same
         * order on every sheet, and so the bar's own width and the one row it takes are comparable
         * across the three styles.
         */
        name: '272-queued-imports-folded',
        view: 'wide',
        drive: async (page) => {
          await dropQueuedNotes(page, QUEUED_NOTES);
          await setPendingFold(page, true);
        },
        modal: 'Pending imports',
        expect: '.pending-imports.collapsed',
        verify: assertQueuedWindow({ folded: true })
      },
      {
        /*
         * The same window at a desktop width in the state it opens in there, holding the three
         * notes a drop carries. It stands beside pane 271, and the two are not the same picture of
         * one thing: that one queues a note through the panel a cached body match draws, which is a
         * route only a window this wide has, while this one and its neighbour use the gesture the
         * three styles share.
         */
        name: '273-queued-imports-open',
        view: 'wide',
        drive: async (page) => {
          await dropQueuedNotes(page, QUEUED_NOTES);
          await setPendingFold(page, false);
        },
        modal: 'Pending imports',
        expect: '.pending-imports:not(.collapsed)',
        verify: assertQueuedWindow({ folded: false })
      }
    ]
  },
  {
    // The per-wiki history trail, which is a Lith's own business rather than an
    // instance's: what the launcher recorded of *this* document, newest first, and the
    // only way back to any of it.
    id: 'history',
    title: 'History trail — the chain, its distances, and the only way back',
    tile: '3x',
    panes: [
      {
        // A full save and the edits recorded after it. The badges are the whole of the
        // explanation: the newest entry is what the row opened, and the rest are steps
        // off it.
        name: '610-chain-full-and-steps',
        view: 'wide',
        modal: 'history-title',
        seed: {
          recents: [handleRow('notes.lith')],
          caches: { 'search_cache_notes.lith': cache([{ title: 'A', text: 'note text' }]) },
          meta: { 'search_cache_meta_notes.lith': versionChain() }
        },
        drive: async (page) => {
          await page.click('.cache-history-button');
          await page.waitForSelector('.history-list li');
          await settle(page, 300);
        },
        clip: '.history-modal',
        expect: '.history-badge.delta'
      },
      {
        // Saved after a change that came from outside this device, so the launcher
        // re-anchored its chain at what it found rather than diffing against a stale
        // HEAD. The only badge that means somebody else wrote this.
        name: '620-after-a-sync',
        view: 'wide',
        modal: 'history-title',
        seed: {
          recents: [handleRow('notes.lith')],
          caches: { 'search_cache_notes.lith': cache([{ title: 'A', text: 'note text' }]) },
          meta: { 'search_cache_meta_notes.lith': driftedChain() }
        },
        drive: async (page) => {
          await page.click('.cache-history-button');
          await page.waitForSelector('.history-badge.sync');
          await settle(page, 300);
        },
        clip: '.history-modal',
        expect: '.history-badge.sync'
      },
      {
        // A wiki with unsaved edits: the same control, marked, because opening it is
        // the recovery the history holds — and the reason the row is worth clicking at
        // all before the file is opened.
        name: '630-unsaved-edits-mark',
        view: 'wide',
        seed: {
          recents: [handleRow('notes.lith'), handleRow('ideas.lith')],
          caches: { 'search_cache_notes.lith': cache([{ title: 'A', text: 'note text' }]) },
          meta: {
            'search_cache_meta_notes.lith': versionChain(),
            'dirty_state_notes.lith': { ts: SAVED_AT, tiddlers: [{ title: 'A', text: 'unsaved' }] }
          }
        },
        expect: '.cache-history-button.modified'
      },
      {
        // The same dirty row, opened. The edits are the trail's top row rather than a note
        // beside the title, because the list is where a reader looks for this Lith's states
        // and the wiki as it stands is one: edits no save has written yet, badged `live`. The
        // amber dashed row is deliberately not the shape of a version, and the distance below
        // it says how long those edits have been waiting since the save under them.
        name: '635-inline-edits-row',
        view: 'wide',
        modal: 'history-title',
        seed: {
          recents: [handleRow('notes.lith')],
          caches: { 'search_cache_notes.lith': cache([{ title: 'A', text: 'note text' }]) },
          meta: {
            'search_cache_meta_notes.lith': versionChain(),
            // Recorded after the newest save, which is the only order that happens: a capture
            // is edits made since something was written, so the pane puts two hours between
            // the row and the save under it and the connector has a distance to draw.
            'dirty_state_notes.lith': { ts: SAVED_AT + 2 * 60 * 60 * 1000, tiddlers: [{ title: 'A', text: 'unsaved' }] }
          }
        },
        drive: async (page) => {
          await page.click('.cache-history-button.modified');
          await page.waitForSelector('.history-entry.inline');
          await settle(page, 300);
        },
        clip: '.history-modal',
        expect: '.history-entry.inline'
      },
      {
        // The case the row exists for, and the one where the old dialog was a dead end: no
        // save has ever been recorded for this Lith, so the trail holds the unsaved capture
        // and nothing else. It also has to be the case where "No versions saved yet" does
        // not turn up as an error over the one row that answers it.
        name: '636-inline-only',
        view: 'wide',
        modal: 'history-title',
        seed: {
          recents: [handleRow('draft.lith')],
          caches: { 'search_cache_draft.lith': cache([{ title: 'A', text: 'note text' }]) },
          meta: { 'dirty_state_draft.lith': { ts: SAVED_AT, tiddlers: [{ title: 'A', text: 'unsaved' }] } }
        },
        drive: async (page) => {
          await page.click('.cache-history-button.modified');
          await page.waitForSelector('.history-entry.inline');
          await settle(page, 300);
        },
        clip: '.history-modal',
        expect: '.history-entry.inline'
      },
      {
        // The capture row opened. This is the answer the mark's own warning never had: the
        // dialog it leads to describes saves, so the edits get a row that can be unfolded
        // into what they are called, how many there are, and the two decisions that need no
        // mount. Merge writes them on top of the document and records a real version;
        // Discard is the mount prompt's other answer. Opening the Lith is neither, because
        // the row in the list behind this dialog already opens it.
        name: '637-capture-actions',
        view: 'wide',
        modal: 'history-title',
        seed: {
          recents: [handleRow('notes.lith')],
          caches: { 'search_cache_notes.lith': cache([{ title: 'A', text: 'note text' }]) },
          meta: {
            'search_cache_meta_notes.lith': versionChain(),
            'dirty_state_notes.lith': {
              ts: SAVED_AT + 2 * 60 * 60 * 1000,
              tiddlers: [
                { title: 'Reading list', text: 'unsaved' },
                { title: 'Morning pages', text: 'unsaved' },
                { title: 'Scratch', text: 'unsaved' }
              ]
            }
          }
        },
        drive: async (page) => {
          await page.click('.cache-history-button.modified');
          await page.waitForSelector('.history-entry.inline');
          await page.click('.history-capture-head');
          await page.waitForSelector('.history-capture-actions');
          await settle(page, 300);
        },
        clip: '.history-modal',
        expect: '.history-capture-actions'
      },
      {
        // The mount-free download, driven rather than described: the row's own trailing icon
        // writes the edits out as a `.lith` and the row then carries the mark every download
        // here wears. What this deck can stage is the unconfirmed hand-off, because the app's
        // own save is not here to prove a write, and that is the mark the browser download
        // earns anyway.
        name: '638-capture-saved',
        view: 'wide',
        modal: 'history-title',
        mode: 'tauri',
        seed: {
          recents: [handleRow('notes.lith')],
          caches: { 'search_cache_notes.lith': cache([{ title: 'A', text: 'note text' }]) },
          meta: {
            'search_cache_meta_notes.lith': versionChain(),
            'dirty_state_notes.lith': {
              ts: SAVED_AT + 2 * 60 * 60 * 1000,
              tiddlers: [
                { title: 'Reading list', text: 'unsaved' },
                { title: 'Morning pages', text: 'unsaved' },
                { title: 'Scratch', text: 'unsaved' }
              ]
            }
          }
        },
        drive: async (page) => {
          await page.click('.cache-history-button.modified');
          await page.waitForSelector('.history-entry.inline');
          await page.click('.history-entry.inline .history-download-button');
          await page.waitForSelector('.history-entry.inline .orphan-pill');
          await settle(page, 300);
        },
        clip: '.history-modal',
        expect: '.history-entry.inline .orphan-pill'
      },
      {
        // A version row's download, which is the press that reported nothing at all on an
        // instance page inside the app: it wrote to the header's status line, and the dialog
        // covers it. The mark now lands on the row the button belongs to, in the same pill the
        // warning dialogs have always used, and the browser's unconfirmed answer is the honest
        // one here for the reason 638 gives.
        name: '639-version-saved',
        view: 'wide',
        modal: 'history-title',
        mode: 'tauri',
        seed: {
          recents: [handleRow('notes.lith')],
          caches: {
            'search_cache_notes.lith': cache([{ title: 'A', text: 'note text' }]),
            // The body the version row hands over. A chain of deltas would have to be seeded
            // link by link to materialize, and one anchored full copy is the same press.
            'search_cache_base_notes.lith_v1': {
              id: 'v1',
              text: JSON.stringify([{ title: 'A', text: 'note text' }])
            }
          },
          meta: {
            'search_cache_meta_notes.lith': {
              headId: 'v1',
              versions: [{ id: 'v1', ts: SAVED_AT, sizeBytes: 41_820, isBase: true }]
            },
            'dirty_state_notes.lith': {
              ts: SAVED_AT + 2 * 60 * 60 * 1000,
              tiddlers: [{ title: 'Reading list', text: 'unsaved' }]
            }
          }
        },
        drive: async (page) => {
          await page.click('.cache-history-button.modified');
          await page.waitForSelector('.history-entry:not(.inline)');
          // Where the button is before the press, so the verify below can hold it there: a mark
          // that lands beside a control is a mark that shoves it out from under the pointer.
          const before = await page.evaluate(() => {
            const box = document.querySelector('.history-entry:not(.inline) .history-download-button').getBoundingClientRect();
            return { left: Math.round(box.left), right: Math.round(box.right) };
          });
          await page.click('.history-entry:not(.inline) .history-download-button');
          await page.waitForSelector('.history-entry:not(.inline) .orphan-pill');
          await page.evaluate((box) => {
            window.__downloadButtonBefore = box;
          }, before);
          await settle(page, 300);
        },
        clip: '.history-modal',
        expect: '.history-entry:not(.inline) .orphan-pill',
        // The mark takes the button's place, so there is no control left to move: what has to
        // hold is that it ends where the button ended, at the row's trailing edge, and that the
        // button itself is gone rather than pushed aside.
        verify: async (page) => {
          const measured = await page.evaluate(() => {
            const mark = document.querySelector('.history-entry:not(.inline) .orphan-pill');
            const box = mark.getBoundingClientRect();
            return {
              before: window.__downloadButtonBefore ?? null,
              role: mark.getAttribute('role'),
              left: Math.round(box.left),
              right: Math.round(box.right),
              buttonStillThere: document.querySelector('.history-entry:not(.inline) .history-download-button') !== null
            };
          });
          if (measured.before === null) throw new Error('the pane did not measure the button before the press');
          if (measured.buttonStillThere) {
            throw new Error('the mark was drawn beside the download button rather than replacing it');
          }
          if (Math.abs(measured.right - measured.before.right) > 1) {
            throw new Error(
              `the mark ended at ${measured.right} where the button ended at ${measured.before.right}, so something moved`
            );
          }
          if (measured.role !== 'status') throw new Error('the mark is drawn without announcing itself');
        }
      },
      {
        // The mark on a browser-only row opens this same dialog, and this is where a
        // touch screen reads the claim the mark can only carry as a title. One pane per
        // way in, because the two rows look nothing alike.
        name: '640-fallback-note',
        view: 'wide',
        modal: 'history-title',
        storage: 'index-db',
        seed: {
          recents: [browserRow('fallback.lith'), browserRow('second.lith')],
          caches: { 'search_cache_fallback.lith': cache([{ title: 'A', text: 'text' }]) },
          meta: { 'search_cache_meta_fallback.lith': versionChain() }
        },
        drive: async (page) => {
          await page.click('.cache-history-button.modified');
          await page.waitForSelector('.browser-only-history-note');
          await settle(page, 300);
        },
        clip: '.history-modal',
        expect: '.browser-only-history-note'
      },
      {
        // The header's other half, and the reason the row's mark no longer opens a
        // confirm dialog of its own: a Lith outside every backed-up folder leads the
        // dialog with the offer to copy it into the folder that is backed up. Two rows,
        // one covered and one not, because the marks exist only once coverage does.
        name: '650-not-backed-up',
        view: 'wide',
        modal: 'history-title',
        mode: 'tauri',
        rust: {
          exists: false,
          pin: PIN,
          entries: [],
          path: VAULT_PATH,
          syncCoverage: { 'D:\\archive\\archive.lith': 'D:\\archive' }
        },
        seed: {
          recents: [diskRow('notes.lith'), diskRow('archive.lith', 'D:\\archive')],
          caches: { 'search_cache_notes.lith': cache([{ title: 'A', text: 'note text' }]) },
          meta: { 'search_cache_meta_notes.lith': versionChain() }
        },
        drive: async (page) => {
          await page.click('.cache-history-button.modified');
          await page.waitForSelector('.history-backup-offer');
          await settle(page, 300);
        },
        clip: '.history-modal',
        expect: '.history-backup-offer'
      }
    ]
  },
  {
    id: 'vault-closed',
    title: 'Saved Instance Logins — the manager, before the PIN',
    tile: '2x',
    panes: [
      {
        // No vault at all. There is nothing to open and nothing to write here: a login
        // is saved for an instance you are already pointing at, so this says what the
        // dialog is for in one line rather than offering a form that would take any
        // address at all — and the key on the row that writes one says the rest.
        name: '310-no-vault-pointer',
        view: 'dialog',
        modal: 'vault-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: { exists: false, pin: PIN, entries: [], path: VAULT_PATH },
        drive: openVaultManager,
        clip: '.vault-modal',
        expect: '.vault-sub'
      },
      {
        name: '320-one-saved-before-the-pin',
        view: 'dialog',
        modal: 'vault-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: {
          exists: true,
          pin: PIN,
          entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }],
          path: VAULT_PATH
        },
        drive: openVaultManager,
        clip: '.vault-modal',
        expect: '.vault-count'
      },
      {
        name: '330-wrong-pin',
        view: 'dialog',
        modal: 'vault-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: {
          exists: true,
          pin: PIN,
          entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }],
          path: VAULT_PATH
        },
        drive: async (page) => {
          await openVaultManager(page);
          await typePin(page, '.vault-unlock-pin', 'ZZZZZZ');
          await settle(page, 400);
        },
        clip: '.vault-modal',
        expect: '.status-line.error'
      },
      {
        // The PIN's own toggle, riding in the label row of the field it reveals — the
        // only check a PIN typed once, at a dialog whose business is opening, ever gets.
        name: '340-pin-reveal-toggle',
        view: 'dialog',
        modal: 'vault-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: {
          exists: true,
          pin: PIN,
          entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }],
          path: VAULT_PATH
        },
        drive: async (page) => {
          await openVaultManager(page);
          await typePin(page, '.vault-unlock-pin', '1TH1C');
          await page.evaluate(() => document.querySelector('.vault-unlock-pin .vault-reveal input').click());
          await settle(page, 300);
        },
        clip: '.vault-modal',
        expect: '.vault-unlock-pin .vault-reveal input:checked'
      },
      {
        /*
         * The one state in which none of the above exists, which is the phone's. The
         * launcher is one bundle on every platform, so what a platform without a vault
         * changes is not a drawing but a capability: the page asks, is told no, and draws no
         * manager, no PIN prompt and no key on a bookmark row. That is the shape the
         * published PWA already has, for the same reason: a platform that keeps credentials
         * itself (Android's WebView asks for the instance's Basic challenge and keeps what
         * was typed) is not helped by a second copy under an app.
         *
         * A dialog missing a button proves nothing in a picture, so the claims are asserted:
         * the dialog is up and still carries its Save action, and the vault's two controls
         * are absent from the whole page rather than merely out of shot. The panes above are
         * the other half of the comparison, drawn by this same build with the platform
         * answering yes.
         */
        name: '350-no-vault-on-this-platform',
        view: 'dialog',
        modal: 'bookmark-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: {
          exists: true,
          pin: PIN,
          entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }],
          path: VAULT_PATH,
          credentials: false
        },
        drive: async (page) => {
          await page.click('.action-pair .bookmark-button');
          await page.waitForSelector('.bookmark-modal');
          await settle(page, 300);
        },
        clip: '.bookmark-modal',
        expect: '.bookmark-modal .modal-action',
        verify: async (page) => {
          const save = await page.query('.bookmark-modal .modal-action');
          if (save.count === 0) {
            throw new Error('the dialog is not drawn at all, so a control missing from it would say nothing');
          }
          const manager = await page.query('.vault-manager-button');
          if (manager.count > 0) {
            throw new Error('the vault manager control is drawn on a platform that answered it has no vault');
          }
          const keys = await page.query('.vault-row-button');
          if (keys.count > 0) {
            throw new Error(`${keys.count} bookmark rows carry a login key on a platform with no vault`);
          }
          const dialogs = await page.query('.vault-modal');
          if (dialogs.count > 0) {
            throw new Error('a vault dialog is mounted on a platform with no vault');
          }
        }
      }
    ]
  },
  {
    id: 'vault-open',
    title: 'Saved Instance Logins — the list, and the dialog that writes one',
    tile: '4x',
    panes: [
      {
        name: '410-two-logins',
        view: 'dialog',
        modal: 'vault-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: {
          exists: true,
          pin: PIN,
          entries: [
            { origin: 'https://personal.lithic.uk', user: 'keeper' },
            { origin: 'https://www.foobar.com', user: 'keeper' }
          ],
          path: VAULT_PATH
        },
        drive: async (page) => {
          await openVaultManager(page);
          await typePin(page, '.vault-unlock-pin', PIN);
          await settle(page, 500);
        },
        clip: '.vault-modal',
        expect: '.vault-list li'
      },
      {
        name: '420-per-row-verdicts',
        view: 'dialog',
        modal: 'vault-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: {
          exists: true,
          pin: PIN,
          entries: [
            { origin: 'https://personal.lithic.uk', user: 'keeper' },
            { origin: 'https://www.foobar.com', user: 'keeper' }
          ],
          path: VAULT_PATH,
          verdicts: { 'https://personal.lithic.uk': 'accepted', 'https://www.foobar.com': 'refused' },
          details: LOGIN_DETAILS
        },
        drive: async (page) => {
          await openVaultManager(page);
          await typePin(page, '.vault-unlock-pin', PIN);
          await settle(page, 500);
          await page.evaluate(() => {
            for (const button of document.querySelectorAll('.vault-list .vault-test')) button.click();
          });
          await settle(page, 500);
        },
        clip: '.vault-modal',
        expect: '.vault-check.refused'
      },
      {
        // A row's key, for an address nothing is saved for: the address arrives with
        // the row, so there is no field anywhere that would accept any other one. The
        // instance is asked about what is typed here, which is the only thing that can
        // tell a mistyped password from a correct one.
        name: '430-row-key-refused',
        view: 'dialog',
        modal: 'credential-offer-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: {
          exists: true,
          pin: PIN,
          entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }],
          path: VAULT_PATH,
          verdicts: { 'https://www.foobar.com': 'refused' },
          details: LOGIN_DETAILS
        },
        drive: async (page) => {
          await openRowKey(page, 'www.foobar.com');
          await typeOfferedLogin(page, 1200);
        },
        clip: '.vault-modal',
        expect: '.vault-check-line.refused'
      },
      {
        name: '440-row-key-accepted',
        view: 'dialog',
        modal: 'credential-offer-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: {
          exists: true,
          pin: PIN,
          entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }],
          path: VAULT_PATH,
          verdicts: { 'https://wiki.foobar.com': 'accepted' },
          details: LOGIN_DETAILS
        },
        drive: async (page) => {
          await openRowKey(page, 'wiki.foobar.com');
          await typeOfferedLogin(page, 1200);
        },
        clip: '.vault-modal',
        expect: '.vault-check-line.accepted'
      },
      {
        // The one state that only exists between the question and its answer.
        name: '450-row-key-checking',
        view: 'dialog',
        modal: 'credential-offer-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: {
          exists: true,
          pin: PIN,
          entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }],
          path: VAULT_PATH,
          verdicts: { 'https://wiki.foobar.com': 'accepted' },
          details: LOGIN_DETAILS,
          checkDelayMs: 20000
        },
        drive: async (page) => {
          await openRowKey(page, 'wiki.foobar.com');
          await typeOfferedLogin(page, 900);
        },
        clip: '.vault-modal',
        expect: '.vault-check-line.busy'
      },
      {
        // The recovery path, and now the only way the PIN changes: destroying the vault
        // is what a forgotten PIN costs, so it is asked about rather than done. It is
        // also the one control that takes no PIN, which is exactly why it needs asking.
        name: '460-forget-confirm',
        view: 'dialog',
        modal: 'confirm-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: {
          exists: true,
          pin: PIN,
          entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }],
          path: VAULT_PATH
        },
        drive: async (page) => {
          await openVaultManager(page);
          await typePin(page, '.vault-unlock-pin', PIN);
          await settle(page, 500);
          await page.evaluate(() =>
            [...document.querySelectorAll('.vault-modal .modal-action')]
              .find((node) => node.textContent.includes('Forget Everything'))
              .click()
          );
          await page.waitForSelector('.confirm-modal');
          await settle(page, 300);
        },
        clip: '.confirm-modal',
        expect: '.confirm-modal'
      },
      {
        // The shape before anything is typed: the offer an instance made while it was
        // opening, with both answers — and no PIN, because half of them write nothing.
        name: '470-offer-before-typing',
        view: 'dialog',
        modal: 'credential-offer-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: {
          exists: true,
          pin: PIN,
          entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }],
          path: VAULT_PATH,
          details: LOGIN_DETAILS
        },
        drive: async (page) => {
          await openBookmark(page, 'www.foobar.com');
          await page.waitForSelector('#credential-offer-title');
          await settle(page, 300);
        },
        clip: '.vault-modal',
        expect: '.credential-offer-pin'
      },
      {
        name: '480-offer-refused',
        view: 'dialog',
        modal: 'credential-offer-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: {
          exists: true,
          pin: PIN,
          entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }],
          path: VAULT_PATH,
          verdicts: { 'https://www.foobar.com': 'refused' },
          details: LOGIN_DETAILS
        },
        drive: async (page) => {
          await openBookmark(page, 'www.foobar.com');
          await page.waitForSelector('#credential-offer-title');
          await page.type('.credential-offer-user', 'keeper');
          await page.type('.credential-offer-password', 's3cret');
          await settle(page, 1200);
        },
        clip: '.vault-modal',
        expect: '.vault-check-line.refused'
      },
      {
        // First run, and the only place a PIN is chosen: the dialog that writes the first
        // login is the one that gets the vault's secret, so there is no separate setup.
        name: '490-offer-first-run',
        view: 'dialog',
        modal: 'credential-offer-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: { exists: false, pin: PIN, entries: [], path: VAULT_PATH, details: LOGIN_DETAILS },
        drive: async (page) => {
          await openBookmark(page, 'www.foobar.com');
          await page.waitForSelector('#credential-offer-title');
          await settle(page, 300);
        },
        clip: '.vault-modal',
        expect: '.credential-offer-pin-confirm'
      },
      {
        // The three bands, and why a word is shown at all rather than only when
        // something is wrong: each alphabet costs its own number, and that number is the
        // word's tooltip. Digits, then letters, then both.
        name: '500-first-run-weak',
        view: 'dialog',
        modal: 'credential-offer-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: { exists: false, pin: PIN, entries: [], path: VAULT_PATH, details: LOGIN_DETAILS },
        drive: async (page) => {
          await openBookmark(page, 'www.foobar.com');
          await page.waitForSelector('#credential-offer-title');
          await typePin(page, '.credential-offer-pin', '123456');
          await settle(page, 400);
        },
        clip: '.vault-modal',
        expect: '.vault-band.weak'
      },
      {
        name: '510-first-run-average',
        view: 'dialog',
        modal: 'credential-offer-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: { exists: false, pin: PIN, entries: [], path: VAULT_PATH, details: LOGIN_DETAILS },
        drive: async (page) => {
          await openBookmark(page, 'www.foobar.com');
          await page.waitForSelector('#credential-offer-title');
          await typePin(page, '.credential-offer-pin', 'LITHIC');
          await settle(page, 400);
        },
        clip: '.vault-modal',
        expect: '.vault-band.average'
      },
      {
        name: '520-first-run-strong',
        view: 'dialog',
        modal: 'credential-offer-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: { exists: false, pin: PIN, entries: [], path: VAULT_PATH, details: LOGIN_DETAILS },
        drive: async (page) => {
          await openBookmark(page, 'www.foobar.com');
          await page.waitForSelector('#credential-offer-title');
          await typePin(page, '.credential-offer-pin', PIN);
          await settle(page, 400);
        },
        clip: '.vault-modal',
        expect: '.vault-band.strong'
      }
    ]
  },
  {
    // Everything the other four sheets do not reach. These are the dialogs met on the way
    // to something else — bookmarking a server, naming this instance's icon, recovering
    // edits that never reached a file, being told a Lith has gone missing, pointing the
    // folder at GitHub — and only the history and vault sheets had any of them.
    id: 'modals',
    title: 'The rest of the dialogs — bookmarking, the icon, unsaved edits, orphans, sync',
    tile: '4x',
    panes: [
      {
        // How a server gets into the list at all, and the only dialog that owns the same
        // thing the vault manager does: an address.
        name: '710-add-bookmark',
        view: 'dialog',
        modal: 'bookmark-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: {
          exists: true,
          pin: PIN,
          entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }],
          path: VAULT_PATH
        },
        drive: async (page) => {
          await page.click('.action-pair .bookmark-button');
          await page.waitForSelector('.bookmark-modal');
          await settle(page, 300);
        },
        clip: '.bookmark-modal',
        expect: '.bookmark-modal'
      },
      {
        // The one refusal this dialog can raise without a server to ask, and so the one
        // error state of it a sheet can show: the address is not an HTTP address at all.
        name: '720-add-bookmark-not-http',
        view: 'dialog',
        modal: 'bookmark-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: { exists: true, pin: PIN, entries: [], path: VAULT_PATH },
        drive: async (page) => {
          await page.click('.action-pair .bookmark-button');
          await page.waitForSelector('.bookmark-modal');
          await page.type('input[aria-label="Self-hosted instance URL"]', 'ftp://foobar.com');

          await page.evaluate(() =>
            [...document.querySelectorAll('.bookmark-modal .modal-action')]
              .find((node) => node.textContent.includes('Save Bookmark'))
              .click()
          );
          await settle(page, 400);
        },
        clip: '.bookmark-modal',
        expect: '.bookmark-modal .status-line.error'
      },
      {
        // The per-instance prompt, which is a different dialog from the manager's PIN:
        // this one is about one address, it is asked on every load of that instance, and
        // it carries no list, no Forget Everything and no way past it.
        name: '730-instance-unlock',
        view: 'dialog',
        modal: 'instance-unlock-title',
        mode: 'tauri',
        seed: { bookmarks: BOOKMARKS },
        rust: {
          exists: true,
          pin: PIN,
          entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }],
          path: VAULT_PATH
        },
        drive: async (page) => {
          await openBookmark(page, 'personal.lithic.uk');
          await page.waitForSelector('.instance-unlock-pin');
          await settle(page, 300);
        },
        clip: '.vault-modal',
        expect: '.instance-unlock-pin'
      },
      {
        // The icon this deployment is known by — the only dialog in the launcher that
        // exists for one mode.
        name: '740-instance-icon',
        view: 'dialog',
        modal: 'emoji-title',
        mode: 'self-host',
        drive: async (page) => {
          await page.click('.brand-icon-wrap.pickable');
          await page.waitForSelector('.emoji-modal');
          await settle(page, 300);
        },
        clip: '.emoji-modal',
        expect: '.emoji-grid'
      },
      {
        // The same backup dialog the desktop app has, opened on a server. Photographed
        // over `file://`, so the instance cannot be asked anything and this is the state
        // that proves it: the server's copy, and the one line about the instance not
        // answering. The two lines the desktop dialog owns (`Folder`, and the order to
        // save a Lith to disk first) are deliberately absent. The other two halves of
        // this dialog — the picker and the connected view — are the `server` panes below,
        // which need an instance that answers.
        name: '745-instance-github-sync',
        view: 'dialog',
        modal: 'gitsync-title',
        mode: 'self-host',
        drive: async (page) => {
          await page.click('.heading .sync-button');
          await page.waitForSelector('.git-sync-modal');
          await settle(page, 300);
        },
        clip: '.git-sync-modal',
        expect: '.git-sync-modal .modal-action'
      },
      {
        // The picker, which is the one state of this dialog that is a decision rather
        // than a step: the repositories the instance can see, split into the ones Lithic
        // made and the rest, with a fresh one offered above both. Shot through the
        // stand-in instance, because over `file://` there is nothing on the other end to
        // list — which is why this state had no picture before it. The rest of the account
        // is behind its disclosure and closed, which is the default and so the state worth
        // a picture; the smoke leg is what opens it and picks from it.
        name: '746-instance-github-sync-repos',
        view: 'dialog',
        modal: 'gitsync-title',
        mode: 'self-host',
        server: true,
        drive: (page) => reachRepoPicker(page),
        clip: '.git-sync-modal',
        expect: '.git-sync-modal .repo-card'
      },
      {
        // A backed-up instance, settled: the repository it is on, when it last synced
        // by its own clock, and the one thing a connected instance can be told, which is
        // to stop. Pointing it at another repository is that, then connecting again.
        name: '747-instance-github-sync-connected',
        view: 'dialog',
        modal: 'gitsync-title',
        mode: 'self-host',
        server: true,
        drive: async (page) => {
          await reachRepoPicker(page);
          await clickAction(page, '.git-sync-modal .modal-action', 'Start Sync');
          await page.waitForFunction(() =>
            document.querySelector('.git-sync-modal .sync-progress') === null &&
            [...document.querySelectorAll('.git-sync-modal .modal-action')]
              .some((node) => node.textContent.trim() === 'Disconnect')
          );
        },
        clip: '.git-sync-modal',
        expect: '.git-sync-modal .modal-action'
      },
      {
        // What the store's × asks before it deletes. It is the launcher's own dialog rather
        // than the browser's, and it is asked at all because the file behind the row is the
        // one every reader of the instance opens, not a copy held on this device.
        name: '748-instance-delete-confirm',
        view: 'dialog',
        modal: 'confirm-title',
        mode: 'self-host',
        server: true,
        drive: async (page) => {
          stub.addLith('journal.lith', new Date('2026-09-16T09:00:00Z'), 12288);
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForSelector('.recent-row.remote-row .remove-remote');
          await page.click('.recent-row.remote-row .remove-remote');
          await page.waitForSelector('.confirm-modal');
          await settle(page, 300);
        },
        clip: '.confirm-modal',
        expect: '.confirm-modal .modal-action.danger'
      },
      {
        // What a rebuild on an instance asks before it drops something. The scan re-reads
        // the store and compares it with what this device cached: a cached Lith the server
        // does not hold is a copy search can find and nothing can open, so it is named and
        // left to the reader. It is the same dialog the desktop app raises for a Lith
        // missing from a folder; this is the half of it the mock could not reach until the
        // server below started answering its own listing.
        name: '749-instance-rebuild-orphan',
        view: 'dialog',
        modal: 'orphan-title',
        mode: 'self-host',
        server: true,
        seed: {
          caches: { 'search_cache_ghost.lith': cache([{ title: 'Ghost', text: 'a copy the server does not hold' }]) }
        },
        // No Lith is added here: the store the panes above already filled is the listing
        // the scan compares the cache against, and a name in it twice is a list with two
        // rows of the same Lith.
        drive: async (page) => {
          await page.waitForSelector('.reset-cache');
          await page.click('.reset-cache');
          await page.waitForSelector('.orphan-modal');
          await settle(page, 300);
        },
        clip: '.orphan-modal',
        expect: '.orphan-modal .modal-action.danger',
        verify: async (page) => {
          await assertFullBackupMark(page, '.orphan-modal');
        }
      },
      {
        // Edits the launcher captured and never saw saved. Reachable here because a
        // browser-storage Lith mounts from its own cached copy — the same mount path a
        // file takes — so the recovery gate runs, and this is what it asks.
        name: '750-unsaved-edits',
        view: 'dialog',
        modal: 'dirty-title',
        storage: 'index-db',
        seed: {
          recents: [browserRow('notes.lith')],
          caches: { 'search_cache_notes.lith': cache([{ title: 'A', text: 'note text' }]) },
          meta: {
            'dirty_state_notes.lith': {
              ts: SAVED_AT,
              tiddlers: Array.from({ length: 10 }, (_, index) => ({
                title: `Scratch ${index + 1}`,
                text: `edit ${index + 1}`
              }))
            }
          }
        },
        drive: async (page) => {
          await page.click('.recent-row .recent-name');
          await page.waitForSelector('.dirty-modal');
          await settle(page, 300);
        },
        clip: '.dirty-modal',
        expect: '.dirty-tiddler-list li'
      },
      {
        // Backing the folder up to GitHub. The token path is opened in the pane on
        // purpose: a closed `<details>` hides half of what this dialog offers, and what a
        // review needs to see is everything it can ask for.
        name: '770-github-sync',
        view: 'dialog',
        modal: 'gitsync-title',
        mode: 'tauri',
        rust: { exists: false, pin: PIN, entries: [], path: VAULT_PATH },
        seed: { recents: [diskRow('notes.lith')] },
        drive: async (page) => {
          await page.click('.sync-button');
          await page.waitForSelector('.git-sync-modal');
          await page.evaluate(() => document.querySelector('.git-sync-modal .git-sync-advanced summary').click());
          await settle(page, 300);
        },
        clip: '.git-sync-modal',
        expect: '.git-sync-advanced'
      },
      {
        // The folder the user picked for the backup, and the way back to the automatic one.
        // This is the one control in this dialog that changes what is being backed up rather
        // than how, and it is the only state where the reset line is drawn: the line itself
        // is always there, so a sheet with no override is the pane above.
        name: '771-github-sync-folder',
        view: 'dialog',
        modal: 'gitsync-title',
        mode: 'tauri',
        // `syncFolder` rides in `rust` because that object is the mock's config bag for
        // every command, which is where `verdicts` and `checkDelayMs` are set too.
        rust: { exists: false, pin: PIN, entries: [], path: VAULT_PATH, syncFolder: { folder: 'D:\\Lithic', overridden: true } },
        seed: { recents: [diskRow('notes.lith')] },
        drive: async (page) => {
          await page.click('.sync-button');
          await page.waitForSelector('.git-sync-modal .sync-folder-reset');
          await settle(page, 300);
        },
        clip: '.git-sync-modal',
        expect: '.sync-folder-reset'
      },
      {
        // The machine Rust can name no folder for: no recents, no open Lith, and no folder
        // to propose either (no Documents folder, no data home, no home). A fresh download is
        // normally offered `Documents/Lithic` now, which is the pane above; this is the rarer
        // case, and the folder line is drawn empty rather than hidden there because the picker
        // is the only way to give the dialog something to back up. A pane of its own for that
        // reason.
        name: '772-github-sync-no-folder',
        view: 'dialog',
        modal: 'gitsync-title',
        mode: 'tauri',
        rust: { exists: false, pin: PIN, entries: [], path: VAULT_PATH },
        drive: async (page) => {
          await page.click('.sync-button');
          await page.waitForSelector('.git-sync-modal .sync-folder.empty');
          await settle(page, 300);
        },
        clip: '.git-sync-modal',
        expect: '.sync-folder.empty'
      }
    ]
  },
  {
    // The footer's install offer: the one control the launcher draws outside its own
    // column, pinned to the window's corner, and the only place a six-pixel glyph has
    // to hold its own against a 48px button. A crop, and three device pixels to the
    // CSS pixel, because the subject is where that glyph sits in the corner — at sheet
    // size it is a smudge on a pale face.
    //
    // Six panes: the four labels the desktop app chooses between, since the corner has to
    // work in all of them — a first install, an installed copy older than this build, the
    // manual update (the same copy, but the release it was cut from is no longer the
    // newest), and the hint, which is the only state after arrival where anything moves —
    // then the browser's own offer, in the two modes that make one.
    //
    // Every pane is a state the offer reaches *after* it exists, and it does not exist until
    // the app has been told what it should be, so each is shot once the reveal has landed
    // rather than through it (see `waitForMotion`). The offer's arrival is a fact about the
    // whole sheet, not a pane's subject.
    id: 'install-offer',
    title: 'The install offer in every mode — Install, Update Install, Update Available, Install App, and the dismiss hint',
    tile: '3x',
    panes: [
      {
        name: '810-install-offer',
        view: 'wide',
        scale: 3,
        mode: 'tauri',
        // Nothing on disk: a first run, which is the state that asks.
        rust: { install: 'uninstalled' },
        clip: '.install-offer',
        expect: '.install-button'
      },
      {
        // Installed but older than the build — the label that exists only for this,
        // and so asserted rather than trusted: the two panes differ by one word.
        name: '811-install-update-offer',
        view: 'wide',
        scale: 3,
        mode: 'tauri',
        rust: { install: 'stale' },
        drive: async (page) => {
          await page.waitForFunction(() => document.querySelector('.install-button')?.textContent.trim() === 'Update Install');
        },
        clip: '.install-offer',
        expect: '.install-button'
      },
      {
        // The hint word out. It travels left out of the ✕, so this is the state that
        // shows whether the two collide with the button's own label or get clipped.
        name: '812-install-dismiss-hint',
        view: 'wide',
        scale: 3,
        mode: 'tauri',
        rust: { install: 'stale' },
        drive: async (page) => {
          await page.hover('.install-dismiss');
          await page.waitForFunction(() => Number(getComputedStyle(document.querySelector('.install-dismiss-label')).opacity) > 0.9);
          await settle(page, 300);
        },
        clip: '.install-offer',
        expect: '.install-dismiss-label'
      },
      {
        // The manual update: this copy IS the install, and the newest release is not the
        // one it was cut from. The face is orange because the action is a hand-off to the
        // browser, and the label is the only place the two update offers differ.
        name: '813-install-update-available',
        view: 'wide',
        scale: 3,
        mode: 'tauri',
        rust: { install: 'current', runningFromInstall: true, updateAvailable: true },
        drive: async (page) => {
          await page.waitForFunction(() => document.querySelector('.install-button')?.textContent.trim() === 'Update Available');
        },
        clip: '.install-offer',
        expect: '.install-button.update-available'
      },
      {
        // The offer the browser makes, in the mode it was written for: a visitor on the
        // published launcher, whom the browser has told it could install this as an app.
        name: '814-install-offer-pwa',
        view: 'wide',
        scale: 3,
        mode: 'webapp',
        drive: offerPwaInstall,
        clip: '.install-offer',
        expect: '.install-button'
      },
      {
        // And the same offer on an instance's own copy, which is this same artifact
        // served by somebody's server. It is allowed to ask for the same reason the
        // published one is — installability is the browser's answer about the origin in
        // front of it, not about whose launcher this is — so the pane exists to show that
        // the rule is the mode's, not the deployment's. Filmed against the stand-in
        // instance, since a page with no server behind it has nothing to read.
        name: '815-install-offer-instance',
        view: 'wide',
        scale: 3,
        mode: 'self-host',
        server: true,
        drive: offerPwaInstall,
        clip: '.install-offer',
        expect: '.install-button'
      },
      {
        // And the same offer at the one width where it stands somewhere else: on a phone it
        // shares the panel's own foot row with the control the list is rebuilt from, rather
        // than sitting in the window's corner — the corner is width taken off the panel's
        // rows, and the row the rebuild control already occupies is one button wide. An
        // instance is where this matters, because it is the deployment whose window corner
        // holds nothing else: it serves no Github link, so the band the corner reserved was
        // empty until the offer arrived, and is empty again when the offer is dismissed.
        name: '816-install-offer-phone',
        view: 'phone',
        scale: 3,
        mode: 'self-host',
        server: true,
        drive: async (page) => {
          stub.addLith('offer-phone-note.lith', new Date('2026-09-20T09:00:00Z'), 48000);
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForSelector('.recent-row.remote-row');
          await offerPwaInstall(page);
        },
        clip: '.recent-foot',
        expect: '.recent-foot .install-button',
        verify: async (page) => {
          // The word this pane is here to show, and the reason it is asserted rather than left to
          // the eye: the offer clips its own overflow while it widens into the row, so a label the
          // row cannot fit would be clipped away rather than overflowing somewhere a person would
          // notice it. This is the only pane at the width that changes the word.
          //
          // The width is only a claim about the settled row, and a pane's verify runs before the
          // runner settles the page (it frames the crop after the motion has landed), so the wait
          // for that one animation is spelled out here. Mid-flight the button really is wider than
          // the box drawing it, because that clip is what makes the row travel instead of snap.
          for (let attempt = 0; attempt < 60; attempt += 1) {
            const moving = await page.evaluate(() =>
              document
                .getAnimations()
                .some((entry) => entry.animationName === 'install-offer-in-row' && entry.playState === 'running')
            );
            if (!moving) break;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          const offer = await page.evaluate(() => {
            const box = document.querySelector('.recent-foot .install-offer');
            const button = document.querySelector('.recent-foot .install-button');
            if (!box || !button) return null;
            const rect = (node) => node.getBoundingClientRect().width;
            return { label: button.textContent.trim(), offerWidth: rect(box), buttonWidth: rect(button) };
          });
          if (!offer) throw new Error('the phone row install offer could not be measured');
          if (offer.label !== 'Install') {
            throw new Error(`the phone row's install button reads "${offer.label}", not the word the row fits`);
          }
          if (offer.buttonWidth > offer.offerWidth + 1) {
            throw new Error(
              `the phone row leaves its install button ${offer.buttonWidth}px wide in a ${offer.offerWidth}px box`
            );
          }
        }
      },
      {
        // And the same arrival caught halfway, which is the only way this pane can exist: the
        // part of the motion worth looking at is the part that is not visible when it stops,
        // because the pane runner waits for every animation to settle before it frames
        // anything. Paused at 45% of the travel, the offer is about two thirds into the row
        // and the rebuild control has had exactly that much taken off it. Headless Chromium
        // does paint this one — a DOM box animating its own width is drawn in the frame; a
        // native scrollbar is not, which is why the list's reveal has no pane of its own.
        name: '817-install-offer-phone-arriving',
        view: 'phone',
        scale: 3,
        mode: 'self-host',
        server: true,
        drive: async (page) => {
          stub.addLith('offer-arriving-note.lith', new Date('2026-09-20T09:00:00Z'), 48000);
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForSelector('.recent-row.remote-row');
          await offerPwaInstall(page);
          await page.evaluate(() => {
            const offer = document.querySelector('.install-offer');
            // A second run of the same keyframes: the first one is already over, and a
            // finished animation is no longer in `getAnimations()` to be held.
            offer.style.animation = 'none';
            void offer.offsetWidth;
            offer.style.animation = '';
            const animation = offer
              .getAnimations()
              .find((entry) => entry.animationName === 'install-offer-in-row');
            animation.pause();
            animation.currentTime = 81;
          });
        },
        clip: '.recent-foot',
        expect: '.recent-foot .install-button'
      }
    ]
  },
  // The same dialogs again, on the three windows a person actually has. These sit after the
  // sheets that shoot a dialog at its own size and before the translation, so the deck reads:
  // the launcher, the dialogs as objects, then the dialogs on a device, then the language.
  ...DIALOG_SHEETS,
  {
    /*
     * The launcher in Spanish, which is the point of the deck in `launcher-ui/src/copy.ts`.
     * Every pane here is the same state as an English one above it, asked for the same way,
     * with `locale: 'es'` added: that is the *review* path for a translation, and it exists so
     * a language can be looked at without building it. A deployment ships one language
     * instead, chosen when the artifact is built.
     *
     * Nine panes, chosen for the copy rather than the layout: the two action labels, the
     * list's own words and tooltips, then the five dialogs that are mostly sentences (the
     * backup, the history, the recovery prompt, the two credential shapes), the offline
     * banner, and the install offer's button. Between them they are every surface where a
     * translation is more than a word swap.
     *
     * Nothing here is asserted about the language: `expect` is a selector, like every other
     * pane, so a pane that asked for Spanish and got English would still pass. What proves the
     * translation is the deck itself. `const es: Copy` in `copy.ts` fails to compile if a leaf
     * is missing, and these panes are how a person reads the result.
     *
     * Two things stay in the shipped language on purpose, both of them by design rather than
     * by omission: the mock's login verdicts (those sentences are Rust's own, reproduced from
     * `classify_login`), and every address, repository name and file name, since those are
     * data rather than copy.
     */
    id: 'launcher-spanish',
    title: 'El lanzador, en español. The same states, read in the deck’s second language',
    tile: '3x',
    panes: [
      {
        // The actions and the list, with the tooltips that a pointer sees. The search box's
        // placeholder and its own label are the two strings a phone user meets first.
        name: '900-spanish-launcher',
        view: 'wide',
        locale: 'es',
        seed: {
          recents: [handleRow('notas.lith'), handleRow('ideas.lith')],
          caches: { 'search_cache_notas.lith': cache([{ title: 'A', text: 'texto de la nota' }]) },
          meta: { 'search_cache_meta_notas.lith': history(), 'search_cache_meta_ideas.lith': history() }
        },
        expect: '.history-download-icon'
      },
      {
        name: '901-spanish-actions',
        view: 'phone',
        locale: 'es',
        expect: '.action-pair'
      },
      {
        // The offer's own two words, at the size they are read at.
        name: '902-spanish-install-offer',
        view: 'wide',
        scale: 3,
        mode: 'webapp',
        locale: 'es',
        drive: offerPwaInstall,
        clip: '.install-offer',
        expect: '.install-button'
      },
      {
        // The backup dialog, with the token form open: the folder line, the one sentence
        // that says what the button does, and both of the form's placeholders.
        name: '903-spanish-github-sync',
        view: 'dialog',
        modal: 'gitsync-title',
        mode: 'tauri',
        locale: 'es',
        rust: { exists: false, pin: PIN, entries: [], path: VAULT_PATH },
        seed: { recents: [diskRow('notas.lith')] },
        drive: async (page) => {
          await page.click('.sync-button');
          await page.waitForSelector('.git-sync-modal');
          await page.evaluate(() => document.querySelector('.git-sync-modal .git-sync-advanced summary').click());
          await settle(page, 300);
        },
        clip: '.git-sync-modal',
        expect: '.git-sync-advanced'
      },
      {
        // A version chain: the heading the row opens, the three badges, and the one line
        // that says reverting is manual.
        name: '904-spanish-version-history',
        view: 'wide',
        modal: 'history-title',
        locale: 'es',
        seed: {
          recents: [handleRow('notas.lith')],
          caches: { 'search_cache_notas.lith': cache([{ title: 'A', text: 'texto de la nota' }]) },
          meta: { 'search_cache_meta_notas.lith': versionChain() }
        },
        drive: async (page) => {
          await page.click('.cache-history-button');
          await page.waitForSelector('.history-list li');
          await settle(page, 300);
        },
        clip: '.history-modal',
        expect: '.history-badge.delta'
      },
      {
        // The recovery prompt, which is the longest sentence the launcher says: a count, a
        // filename and a timestamp in one clause, and the only pane where Spanish word order
        // around an interpolated name can be checked by eye.
        name: '905-spanish-unsaved-edits',
        view: 'dialog',
        modal: 'dirty-title',
        locale: 'es',
        storage: 'index-db',
        seed: {
          recents: [browserRow('notas.lith')],
          caches: { 'search_cache_notas.lith': cache([{ title: 'A', text: 'texto de la nota' }]) },
          meta: {
            'dirty_state_notas.lith': {
              ts: SAVED_AT,
              tiddlers: Array.from({ length: 10 }, (_, index) => ({
                title: `Borrador ${index + 1}`,
                text: `edición ${index + 1}`
              }))
            }
          }
        },
        drive: async (page) => {
          await page.click('.recent-row .recent-name');
          await page.waitForSelector('.dirty-modal');
          await settle(page, 300);
        },
        clip: '.dirty-modal',
        expect: '.dirty-tiddler-list li'
      },
      {
        // Creating a vault: the PIN to choose, the PIN to repeat, and the two fields of the
        // credential itself. A row's key is the only way in, so this is the shape a first
        // save takes.
        name: '906-spanish-save-login',
        view: 'dialog',
        modal: 'credential-offer-title',
        mode: 'tauri',
        locale: 'es',
        seed: { bookmarks: BOOKMARKS },
        rust: { exists: false, pin: PIN, entries: [], path: VAULT_PATH },
        drive: async (page) => {
          await openRowKey(page, 'wiki.foobar.com');
        },
        clip: '.vault-modal',
        expect: '.credential-offer-user'
      },
      {
        // The manager before the PIN: the count it can state without a secret, the line that
        // says what opening does, and the one destructive control.
        name: '907-spanish-saved-logins',
        view: 'dialog',
        modal: 'vault-title',
        mode: 'tauri',
        locale: 'es',
        seed: { bookmarks: BOOKMARKS },
        rust: {
          exists: true,
          pin: PIN,
          entries: [{ origin: 'https://personal.lithic.uk', user: 'keeper' }],
          path: VAULT_PATH
        },
        drive: openVaultManager,
        clip: '.vault-modal',
        expect: '.vault-count'
      },
      {
        // The banner, and the only state where the launcher has to explain itself in one
        // line about a list the reader can no longer fully trust.
        name: '908-spanish-offline',
        view: 'wide',
        mode: 'self-host',
        server: true,
        locale: 'es',
        seed: { caches: OFFLINE_CACHES },
        drive: goOffline,
        expect: '.offline-banner'
      },
      {
        /*
         * The other way the same language arrives, and the one every real visitor takes
         * before any pin has an opinion: nothing on this URL asks for Spanish, the browser
         * it runs in does (`detect`), so this is the environment being read rather than a
         * request being answered.
         *
         * The drive is what makes the pane a claim rather than a hope. `expect` is a
         * selector, so a Chromium that ignored `--lang` would photograph an English launcher
         * and pass, and the whole point of the pane is that the language was not asked for.
         */
        name: '909-spanish-detected',
        view: 'phone',
        detect: 'es-ES',
        expect: '.action-pair',
        drive: async (page) => {
          const found = await page.evaluate(() => ({
            lang: document.documentElement.lang,
            heading: document.querySelector('h1')?.textContent?.trim()
          }));
          if (found.lang !== 'es-ES' || found.heading !== 'Lithic - Lanzador') {
            throw new Error(`this browser did not arrive speaking Spanish: ${JSON.stringify(found)}`);
          }
        }
      }
    ]
  }
];

// --- running a pane ---------------------------------------------------------

/** Write the fixtures a pane declares, then reload so the app reads them. */
async function applySeed(page, seed) {
  if (seed.bookmarks) {
    await page.evaluate((entries) => {
      localStorage.setItem('bookmarkedInstances', JSON.stringify(entries));
    }, seed.bookmarks);
  }
  // Keys are the store's own: `recentFiles` for the rows, `search_cache_<name>` for a
  // Lith's cached content and `search_cache_meta_<name>` for its recorded versions.
  const writes = { ...(seed.recents ? { recentFiles: seed.recents } : {}), ...(seed.caches ?? {}), ...(seed.meta ?? {}) };
  if (Object.keys(writes).length > 0) {
    await page.evaluate(async (entries) => {
      const request = indexedDB.open('keyval-store', 1);
      await new Promise((ok, fail) => {
        request.onerror = () => fail(request.error);
        request.onsuccess = () => ok();
      });
      const db = request.result;
      await new Promise((ok, fail) => {
        const tx = db.transaction('keyval', 'readwrite');
        for (const [key, value] of Object.entries(entries)) tx.objectStore('keyval').put(value, key);
        tx.oncomplete = ok;
        tx.onerror = () => fail(tx.error);
      });
      db.close();
    }, writes);
  }
  await page.reload({ waitUntil: 'domcontentloaded' });
}

/**
 * The pane's URL: the artifact, with whatever the state needs said in the query.
 *
 * From disk, except for a `server` pane — which is served by the stand-in instance
 * on a loopback origin, because a same-origin `/api/github/*` is the only way the
 * backup dialog's live states exist at all.
 */
function paneUrl(pane) {
  const params = [];
  if (pane.mode) params.push(`mode=${pane.mode}`);
  if (pane.storage) params.push(`storage=${pane.storage}`);
  if (pane.locale) params.push(`lang=${pane.locale}`);
  const base = pane.server ? `${stub.origin}/launcher.html` : `file://${ARTIFACT}`;
  return `${base}${params.length ? `?${params.join('&')}` : ''}`;
}

/**
 * Offer the browser's install prompt by hand, and wait for the offer it produces.
 *
 * The two modes that make their offer with the browser's own prompt — the published
 * launcher, and the launcher an instance serves — are both waiting on
 * `beforeinstallprompt`, which headless Chromium never fires. The app listens for the
 * event rather than for the browser that sends it, so dispatching one is the honest way
 * to reach the state; the alternative would be a pane that photographs a case nobody can
 * see.
 */
async function offerPwaInstall(page, label = null) {
  await page.evaluate(() => window.dispatchEvent(new Event('beforeinstallprompt', { cancelable: true })));
  await page.waitForFunction(
    (expected) => {
      const text = document.querySelector('.install-button')?.textContent.trim();
      // No word asked for: the offer's existence is the event's answer, and that is the
      // whole of what this drive has to establish.
      return expected === null ? Boolean(text) : text === expected;
    },
    {},
    label
  );
}

/**
 * Let finite animations land before the pane is framed and shot.
 *
 * The install offer rises into place once the app has decided to show it, and a
 * screenshot taken inside that motion is a half-transparent button, cropped to a box
 * that is itself still moving. Waiting on the animations beats sleeping a fixed time:
 * it ends when the motion does, and a pane with nothing moving pays nothing for it.
 *
 * Finite ones only. The status dots and the sync spinner loop forever — that is what
 * they are for, they mean "still working" — so a pane containing one would be waiting
 * for an animation with no end, and the ceiling below is what keeps that from becoming
 * a hang. Nothing here waits longer than the motion it is actually waiting for.
 */
async function waitForMotion(page, ceiling = 600) {
  await page.evaluate((limit) => {
    const moving = document.getAnimations().filter((animation) => {
      const timing = animation.effect?.getComputedTiming();
      return timing && timing.iterations !== Infinity;
    });
    return Promise.race([
      Promise.all(moving.map((animation) => animation.finished.catch(() => {}))),
      new Promise((resolve) => setTimeout(resolve, limit))
    ]);
  }, ceiling);
}

/** Crop to the pane's element, if it asked for one, expanded by a little air. */
async function clipFor(page, pane, view) {
  if (!pane.clip) return undefined;
  const box = await page.$eval(pane.clip, (node) => {
    const rect = node.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  });
  const pad = pane.pad ?? 20;
  const x = Math.max(0, Math.floor(box.x - pad));
  const y = Math.max(0, Math.floor(box.y - pad));
  const clip = {
    x,
    y,
    width: Math.min(view.width - x, Math.ceil(box.width + pad * 2)),
    height: Math.min(view.height - y, Math.ceil(box.height + pad * 2))
  };
  if (box.height + pad * 2 > view.height) {
    console.warn(`  ! ${pane.name}: the element is taller than the viewport, so this pane is cropped`);
  }
  return clip;
}

/** Photograph one pane. Throws with the pane's name if its state never arrived. */
async function runPane(browser, pane) {
  const view = pane.scale
    ? { ...VIEW[pane.view ?? 'phone'], deviceScaleFactor: pane.scale }
    : VIEW[pane.view ?? 'phone'];
  const errors = [];
  const noise = (text) =>
    text.includes('Failed to load resource') ||
    text.includes('ERR_FILE_NOT_FOUND') ||
    text.includes('ERR_FAILED') ||
    (text.includes('Access to manifest') && text.includes('CORS policy'));
  const context = await browser.createBrowserContext();
  try {
    const page = await context.newPage();
    page.on('pageerror', (error) => {
      if (!noise(error.message)) errors.push(error.message);
    });
    page.on('console', (message) => {
      if (message.type() === 'error' && !noise(message.text())) errors.push(message.text());
    });
    await page.setViewport(view);
    if (pane.mode === 'tauri') {
      await installRust(page, { details: LOGIN_DETAILS, ...pane.rust });
    }
    await page.goto(paneUrl(pane), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('main.container', { timeout: 10000 });
    if (pane.seed) await applySeed(page, pane.seed);
    await settle(page);
    if (pane.drive) await pane.drive(page);
    try {
      await page.waitForSelector(pane.expect, { timeout: 8000 });
    } catch (error) {
      // A pane that never reached its state is still worth looking at: what
      // rendered instead is usually the answer, and the commands the page asked
      // for are the other half of it. Both are kept, then the pane fails.
      // The crop is asked for here rather than from above the wait, and it may be
      // the very thing that is missing — a pane cropped to an element that never
      // rendered would otherwise throw out of the crop and report a bad selector in
      // place of the state that never arrived.
      let clip;
      try {
        clip = await clipFor(page, pane, view);
      } catch {
        clip = undefined;
      }
      await page.screenshot({
        path: join(RAW_DIR, `${pane.name}-unreached.png`),
        clip,
        captureBeyondViewport: false
      });
      const asked = await page.evaluate(() =>
        (window.__lithicVault?.calls ?? []).map((call) => call.command).join(', ')
      );
      throw new Error(
        `${error.message.split('\n')[0]}\n      saw: ${await page.evaluate(() =>
        [...document.querySelectorAll('.vault-check-line, .vault-check')]
          .map((node) => `${node.className}: ${node.textContent.trim()}`)
          .join(' | ') || 'no verdict element at all'
      )}\n      asked Rust for: ${asked || 'nothing'}\n      console: ${errors.join(' | ') || 'clean'}`
      );
    }
    // A page-shape invariant rather than a claim about one pane: every dialog draws the same
    // PIN row, so every pane that draws one is where the centring is checked, without a list of
    // panes to keep in step. It is a no-op in the panes that draw no PIN at all.
    await assertPinsCentred(page);
    if (pane.verify) {
      await pane.verify({
        evaluate: (fn, ...args) => page.evaluate(fn, ...args),
        query: async (selector) => page.evaluate((css) => {
          const elements = [...document.querySelectorAll(css)];
          return {
            count: elements.length,
            visibleCount: elements.filter((element) => {
              const style = getComputedStyle(element);
              const rect = element.getBoundingClientRect();
              return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
            }).length
          };
        }, selector)
      });
    }
    // Only now is the pane framed: its state is on screen and anything that arrived with
    // a motion has landed, so the crop is the settled box rather than a moving one.
    await waitForMotion(page);
    const clip = await clipFor(page, pane, view);
    // The walk, for a pane that claims a dialog: reaching the state asked for is not the
    // same as reaching the dialog, and a claim nobody checks is a claim that drifts. Read
    // from the DOM rather than inferred from `expect`, because `expect` is a fragment of
    // the state and this is the thing the coverage report counts.
    if (pane.modal) {
      const mounted = await page.evaluate((name) => {
        if (document.querySelector(`[aria-labelledby="${name}"]`)) return true;
        return [...document.querySelectorAll('[aria-label]')].some(
          (node) => node.getAttribute('aria-label') === name
        );
      }, pane.modal);
      if (!mounted) throw new Error(`this state arrived without the "${pane.modal}" dialog in it`);
    }
    // The words as they render, which the PNG cannot be searched and a copy
    // review should not have to squint at. Read from the same element the pane is
    // cropped to, so the deck and the picture describe the same thing.
    const text = await page.evaluate((selector) => {
      const node = selector ? document.querySelector(selector) : document.body;
      return (node?.innerText ?? '').replace(/\n{3,}/g, '\n\n').trim();
    }, pane.clip ?? null);
    await page.screenshot({
      path: join(RAW_DIR, `${pane.name}.png`),
      clip,
      captureBeyondViewport: false
    });
    return { pane, errors, text };
  } finally {
    await context.close();
  }
}

// --- dialog coverage --------------------------------------------------------

/**
 * Dialogs no pane draws, and why not.
 *
 * Every entry is a deliberate gap, and each is a fact about the launcher rather than
 * about the gallery: the dialog exists and is reachable, just not from anything this
 * harness can drive. A dialog in neither a pane nor this map is reported as a gap nobody
 * explained — which is what makes a modal added to the launcher turn up in the report the
 * next time the gallery runs, instead of going unnoticed until somebody remembers it
 * should be on a sheet.
 */
const UNPHOTOGRAPHED = {
  'collision-title':
    'needs a second writer on a live server: it appears only when somebody else holds the lock on a remote Lith, and there is no server under `file://`.',
};

/*
 * `orphan-title` was here, for as long as self-host hid the rebuild control. The scan's
 * listing comes from Rust on disk and from the store on a server, and the fixture — which
 * is a file, or a server with nothing behind the two paths it was asked for — answered
 * neither. It answers the store's listing now, which is why
 * `749-instance-rebuild-orphan` can photograph what the scan asks.
 */

/**
 * Every dialog and named live region the launcher declares, read out of `App.svelte`.
 *
 * The source is the only complete list: one of these is in the DOM only while it is open, so
 * nothing at runtime can enumerate them, and a check that asked a page would see exactly the
 * ones the panes had already opened.
 *
 * A region is named by its `aria-labelledby` id — or, for the entries that have no heading to
 * point at, its own `aria-label`. Either way the name is what a pane's `modal` claim has to say,
 * which is what makes the two halves of this comparable.
 *
 * Dialogs are what this started as. The second half is the windows that are NOT dialogs and can
 * still go missing from the deck unseen: the queued-imports window was in no pane at all, and
 * nothing said so, because it is a `role="status"` rather than a dialog. What divides the two
 * kinds of live region is the name — the status *lines* are unnamed sentences on the page, while
 * a named one is an object that floats and can be claimed — so only the named ones are listed.
 */
async function namedRegions() {
  const source = await readFile(resolve('launcher-ui/src/App.svelte'), 'utf8');
  const english = englishLeaves(await readFile(resolve('launcher-ui/src/copy.ts'), 'utf8'));
  const found = new Map();
  source.split('\n').forEach((line, index) => {
    const dialog = line.includes('role="dialog"');
    const namedStatus = line.includes('role="status"') && line.includes('aria-label');
    if (!dialog && !namedStatus) return;
    const role = dialog ? 'dialog' : 'status';
    // An id is the name that matters: it is what `aria-labelledby` points at, no language
    // touches it, and a Spanish pane can claim it as readily as an English one.
    const literal = /aria-labelledby="([^"]+)"/.exec(line) ?? /aria-label="([^"]+)"/.exec(line);
    if (literal) {
      if (!found.has(literal[1])) found.set(literal[1], { role, line: index + 1 });
      return;
    }
    // One dialog is named by its own label instead of a heading, and since the copy moved
    // into the deck that label is a reference rather than a string. The claim a pane makes
    // has to name what the DOM actually says, so the reference is resolved against the
    // English deck: a pane is written in the shipped language, and this is where that
    // language lives. A reference this cannot resolve is reported as a pane claiming a
    // dialog the source does not declare, which is loud rather than quiet.
    const reference = /aria-label=\{copy\.([A-Za-z0-9_.]+)\}/.exec(line);
    if (!reference) return;
    const value = english.get(reference[1]);
    if (value && !found.has(value)) found.set(value, { role, line: index + 1 });
  });
  return found;
}

/**
 * The English deck's leaves, as `path` → the string it holds.
 *
 * Walked by indentation, the only structure this needs: a line that opens `{` starts a
 * level, and a line whose value is a quoted string is a leaf. It reads `const en = {` up to
 * the brace that closes it and stops, because a translation holds the same strings in the
 * same keys and the answer wanted here is the shipped language's.
 *
 * Deliberately shallow. It resolves the handful of leaves a dialog's name is drawn from and
 * is not a parser for the deck: a leaf whose value is built the night before (a function, a
 * concatenation) simply is not in the map, and the report says so out loud.
 */
function englishLeaves(source) {
  const start = source.indexOf('const en = {');
  const end = source.indexOf('\n};', start);
  const leaves = new Map();
  if (start === -1 || end === -1) return leaves;
  const stack = [];
  for (const line of source.slice(start, end).split('\n')) {
    const key = /^(\s*)([A-Za-z0-9_]+):/.exec(line);
    if (!key) continue;
    const indent = key[1].length;
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
    const value = /:\s*(?:'([^']*)'|"([^"]*)")/.exec(line);
    if (value) {
      leaves.set([...stack.map((level) => level.name), key[2]].join('.'), value[1] ?? value[2]);
    } else if (line.trimEnd().endsWith('{')) {
      stack.push({ indent, name: key[2] });
    }
  }
  return leaves;
}

/**
 * Who draws what, and what nothing draws.
 *
 * Reported in two groups, because the two are inventoried the same way and read differently: a
 * dialog is a decision in front of the user, and a named window is an object that floats over the
 * page. What is counted is the same either way — a pane claims a name, and a name in the source
 * with no pane is a state nobody has looked at.
 */
function coverageReport(regions, drawn, kept) {
  const entries = [...regions].map(([id, region]) => {
    const panes = drawn.get(id) ?? [];
    return panes.length > 0
      ? { id, role: region.role, panes }
      : { id, role: region.role, panes, gap: UNPHOTOGRAPHED[id] ?? null, line: region.line };
  });
  // The other half of the same mistake: a claim for a dialog or window the source no longer
  // declares, which is a pane photographing something that has been renamed or removed.
  const stale = [...drawn]
    .filter(([id]) => !regions.has(id))
    .map(([id, panes]) => ({ id, panes }));
  const groups = [
    { role: 'dialog', label: 'Dialogs', one: 'dialog', many: 'dialogs', heading: '## Dialogs' },
    { role: 'status', label: 'Named windows', one: 'named window', many: 'named windows', heading: '## Named windows' }
  ]
    .map((group) => {
      const mine = entries.filter((entry) => entry.role === group.role);
      return {
        ...group,
        entries: mine,
        drawn: mine.filter((entry) => entry.panes.length > 0).length,
        total: mine.length,
        gaps: mine.filter((entry) => entry.gap).length,
        unexplained: mine.filter((entry) => entry.panes.length === 0 && !entry.gap).map((entry) => entry.id)
      };
    })
    .filter((group) => group.total > 0);
  const counts = groups.map((group) => `${group.total} ${group.total === 1 ? group.one : group.many}`).join(' and ');
  const lines = [
    '# Dialog and window coverage',
    '',
    `${counts} in \`launcher-ui/src/App.svelte\`, and the pane that draws each.`,
    'Written by `npm run gallery`, where the walk is the sheet: a pane that claims a',
    'dialog or a window has to find it in the DOM before it takes its picture.',
    ''
  ];
  for (const group of groups) {
    lines.push(group.heading, '');
    for (const entry of group.entries) {
      if (entry.panes.length > 0) lines.push(`- \`${entry.id}\` — ${entry.panes.join(', ')}`);
      else if (entry.gap) lines.push(`- \`${entry.id}\` — no pane: ${entry.gap}`);
      else lines.push(`- \`${entry.id}\` (App.svelte:${entry.line}) — **no pane, and no reason given**`);
    }
    lines.push('');
  }
  for (const entry of stale) {
    lines.push(`- \`${entry.id}\` — claimed by ${entry.panes.join(', ')}, but no such dialog or window in the source`);
  }
  for (const group of groups) {
    lines.push(`${group.drawn} of ${group.total} ${group.total === 1 ? group.one : group.many} drawn by a pane.`);
  }
  lines.push(
    '',
    kept.length === 0
      ? 'Every claim above was walked in this run.'
      : `This run re-shot ${SHEETS.length - kept.length} of ${SHEETS.length} sheets; the claims on ${kept
          .map((entry) => entry.sheet.id)
          .join(', ')} were walked when their own sheet was last shot.`
  );
  return {
    text: `${lines.join('\n')}\n`,
    entries,
    stale,
    groups,
    unexplained: groups.flatMap((group) => group.unexplained),
    gaps: groups.reduce((total, group) => total + group.gaps, 0),
    drawn: groups.reduce((total, group) => total + group.drawn, 0),
    total: groups.reduce((total, group) => total + group.total, 0)
  };
}

// --- tiling -----------------------------------------------------------------

/** Tile one sheet at the path this run keeps sheets at. See `scripts/sheet-tile.mjs`. */
async function montage(sheet, files) {
  return tileSheet(sheet, files, join(OUT_DIR, `sheet-${sheet.id}.png`));
}

/**
 * Every pane's words, in reading order, as one document.
 *
 * Separated from the images on purpose: tiling is for judging shape and weight,
 * and this is for judging the sentence — which is easier to fix as a list of
 * lines than as a picture of one. The state each line belongs to is the heading,
 * so a rewrite can cite where it came from.
 */
function copyDeck(sheets, results, kept) {
  const lines = [
    '# Launcher copy deck',
    '',
    'Every state the gallery draws, in reading order, as the words render. Generated',
    'by `npm run gallery` — edit the launcher, not this file.',
    ''
  ];
  // A filtered run holds the words of the sheets it shot and nothing else: the deck is a
  // reading of the run, so it says which run that was rather than looking complete.
  if (kept.length > 0) {
    lines.push(`Only the sheets this run re-shot: ${sheets.map((sheet) => sheet.id).join(', ')}.`, '');
  }
  for (const sheet of sheets) {
    lines.push(`## ${sheet.title}`, '');
    for (const entry of results[sheet.id] ?? []) {
      lines.push(`### ${entry.pane.name}`, '');
      const text = (entry.text ?? '').replace(/\n/g, '\n> ');
      lines.push(text ? `> ${text}` : '> _(nothing rendered)_', '');
    }
  }
  return `${lines.join('\n')}\n`;
}

/** When a sheet that was not re-shot took its picture, in the page's own timezone. */
function shotAt(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * A short note on what each family is for, for whoever is reading the deck.
 *
 * The module carries these as doc comments; this is the deck's own wording, since a comment
 * cannot be read at runtime. It is deliberately terse: the swatches are the point.
 */
const FAMILY_NOTES = {
  surface: 'Backgrounds, from the app shell down to a raised control.',
  line: 'Borders, outlines, strokes and the scrollbar thumb.',
  ink: 'Text, and the tinted greys the chrome writes in.',
  shadow: 'Blacks, for shadows and the dim behind a modal.',
  accent: 'The install button blue, and the app\u2019s this is the thing colour.',
  amber: 'The focus ring, and everything the sheet flags rather than refuses.',
  ok: 'A thing that worked.',
  danger: 'A thing that failed.',
  sync: 'A sync in flight, which is neither a failure nor a success.'
};

/**
 * The palette, as one page.
 *
 * Every swatch is drawn from `color-palette.ts` rather than written out here, so the deck
 * cannot show a colour the launcher does not use: the tokens, their values and the wash
 * compositing all come from the module. That is the only way to review all 53 at once,
 * spread otherwise across the sheet's custom properties.
 */
function paletteDeck() {
  const tokens = new Map(paletteTokens().map((token) => [token.name, token.value]));
  const chip = (value) => `<span class="chip" style="background: ${value}"></span>`;
  // A wash is translucent, so it needs a backdrop to be visible at all. Painted as a
  // background image over the panel colour rather than a second `background` layer: a
  // colour is only legal in the last layer of that shorthand, and this way it composites.
  const washChip = (value) =>
    `<span class="chip" style="background-color: ${paletteValue('surface.panel')}; background-image: linear-gradient(${value}, ${value})"></span>`;
  const row = (name, value, swatch) => `        <li>\n          ${swatch}\n          <code>${name}</code>\n          <span class="value">${value}</span>\n        </li>`;
  const families = Object.entries(PALETTE)
    .map(([family, tones]) => {
      const rows = Object.entries(tones)
        .map(([tone, value]) => {
          const [red, green, blue] = [1, 3, 5].map((at) => parseInt(value.slice(at, at + 2), 16));
          return row(variableName(`${family}.${tone}`), `${value} · rgb(${red}, ${green}, ${blue})`, chip(value));
        })
        .join('\n');
      return `      <h3>${family}<span>${FAMILY_NOTES[family] ?? ''}</span></h3>\n      <ul class="swatches">\n${rows}\n      </ul>`;
    })
    .join('\n');
  // A wash is paint, not ink: it is drawn over the panel it usually sits on so the tint is
  // visible at all. The chip stacks the wash on top of `surface.panel` in one background.
  const washes = Object.entries(WASHES)
    .map(([name, wash]) =>
      row(`--lithic-${name}`, `${wash.of} at ${wash.alpha * 100}%`, washChip(tokens.get(`--lithic-${name}`)))
    )
    .join('\n');
  const bg = (surface) => `background: ${surface}`;
  const feed = tokens.get('--lithic-amber-wash-16');
  const banner = `background-color: ${paletteValue('surface.panel')}; background-image: linear-gradient(${feed}, ${feed})`;
  const pairings = [
    ['Body ink on the app shell', bg(paletteValue('surface.app')), paletteValue('ink.base'), 'Body text'],
    ['Secondary ink on a panel', bg(paletteValue('surface.panel')), paletteValue('ink.muted'), 'Secondary label'],
    ['Hint ink on a card', bg(paletteValue('surface.card')), paletteValue('ink.faint'), 'Hint under a field'],
    ['Accent ink on a filled accent control', bg(paletteValue('accent')), paletteValue('accent.ink'), 'Install'],
    ['Inverse ink on a filled danger control', bg(paletteValue('danger.base')), paletteValue('ink.inverse'), 'Remove'],
    ['Amber ink on an amber banner', banner, paletteValue('amber.soft'), 'A flagged banner'],
    ['Danger status on a panel', bg(paletteValue('surface.panel')), paletteValue('danger.status'), 'Something failed'],
    ['Sync ink on a panel', bg(paletteValue('surface.panel')), paletteValue('sync.deep'), 'Sync in flight'],
    ['Saved ink on a panel', bg(paletteValue('surface.panel')), paletteValue('ok.pale'), 'Saved'],
    ['A card the pointer can take', bg(paletteValue('surface.card')), paletteValue('ink.soft'), 'Hover a card']
  ]
    .map(
      ([label, background, color, sample]) =>
        `      <div class="pairing" style="${background}; color: ${color}">\n        <b>${sample}</b><small>${label}</small>\n      </div>`
    )
    .join('\n');
  return `  <section class="palette">
    <h2>Palette — every colour the launcher draws</h2>
    <p class="artifact">${paletteTokens().length} tokens from <code>launcher-ui/src/color-palette.ts</code> — one ramp per job, and a wash is a colour and an alpha.</p>
${families}
      <h3>washes<span>Each shown over <code>surface.panel</code>.</span></h3>
      <ul class="swatches">
${washes}
      </ul>
      <h3>pairings<span>A few of the real combinations the launcher draws.</span></h3>
      <div class="pairings">
${pairings}
      </div>
  </section>`;
}

/** A page that shows every sheet, so a review is one tab rather than four files. */
function contactPage(sheets, kept, results, artifact, coverage) {
  const dialogRows = coverage.entries
    .map((entry) => {
      const note = entry.gap ?? (entry.line ? `no pane, and no reason given (App.svelte:${entry.line})` : '');
      return `      <li><code>${entry.id}</code> — ${entry.panes.length > 0 ? entry.panes.join(', ') : note}</li>`;
    })
    .join('\n');
  // Every sheet, whether or not this run shot it: the page is the launcher, and a run that
  // looked at one sheet is not a launcher with one screen. A sheet that did not run keeps
  // its picture, with the date it was taken, because a stale sheet that says so is worth
  // more than a fresh page that silently dropped it.
  const keptById = new Map(kept.map((entry) => [entry.sheet.id, entry]));
  const scope = sheets.map((sheet) => sheet.id).join(', ');
  const rows = SHEETS.map((sheet) => {
    const shot = results[sheet.id] !== undefined;
    // The pane list comes from the same place either way, so a kept section is readable
    // rather than a name and a mystery.
    const panes = (shot ? results[sheet.id].map((entry) => entry.pane) : sheet.panes)
      .map((pane) => `<li><b>${pane.name}</b> — <code>${pane.expect}</code></li>`)
      .join('\n');
    const at = keptById.get(sheet.id)?.at ?? null;
    const note = shot
      ? ''
      : `\n    <p class="kept">${at === null ? 'Not shot yet: run the gallery with no sheet filter.' : `Not re-shot in this run. This picture is from ${shotAt(at)}.`}</p>`;
    const image = shot || at !== null ? `\n    <img src="sheet-${sheet.id}.png" alt="${sheet.title}" />` : '';
    return `  <section>\n    <h2>${sheet.title}</h2>${note}${image}\n    <ol>${panes}</ol>\n  </section>`;
  }).join('\n');
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Lithic launcher — UI gallery</title>
    <style>
      body { margin: 0; padding: 32px; background: #121212; color: #e7e1e9;
             font: 15px/1.6 system-ui, sans-serif; }
      h1 { margin: 0 0 24px; }
      h2 { margin: 0 0 14px; font-size: 1.1rem; color: #f0c674; }
      section { margin: 0 0 56px; }
      img { display: block; max-width: 100%; border: 1px solid #333; border-radius: 6px; }
      ol { margin: 14px 0 0; padding-left: 22px; color: #b9b3bd; font-size: 0.86rem; }
      code { color: #8ab4f8; }
      .artifact { margin: -14px 0 32px; color: #8f8f8f; font-size: 0.86rem; }
      .kept { margin: 0 0 12px; color: #e6b95c; font-size: 0.86rem; }
      .palette h3 { margin: 26px 0 10px; font-size: 0.95rem; color: #f0c674; }
      .palette h3 span { margin-left: 10px; font-weight: 400; color: #8f8f8f; }
      .swatches { list-style: none; margin: 0; padding: 0; display: grid;
                  grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 8px 20px; }
      .swatches li { display: flex; align-items: center; gap: 10px; font-size: 0.8rem; }
      .chip { flex: 0 0 auto; width: 30px; height: 30px; border-radius: 5px; border: 1px solid #333; }
      .swatches .value { margin-left: auto; color: #b9b3bd; font-size: 0.74rem; }
      .pairings { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; }
      .pairing { border: 1px solid #333; border-radius: 6px; padding: 12px; font-size: 0.8rem; }
      .pairing b { display: block; }
      .pairing small { display: block; margin-top: 4px; opacity: 0.65; }
    </style>
  </head>
  <body>
    <h1>Lithic launcher — UI gallery</h1>      <p class="artifact">Shooting <code>${artifact}</code> — the words are in <a href="copy-deck.md">copy-deck.md</a>, the dialog and window list in <a href="modal-coverage.md">modal-coverage.md</a></p>
${paletteDeck()}
${kept.length > 0 ? `    <p class="kept">This run re-shot ${scope}. ${kept.length} sheet${kept.length === 1 ? '' : 's'} below kept the picture from the run before it.</p>\n` : ''}
  <section>
    <h2>Dialogs — every one the launcher declares, and the pane that draws it</h2>
    <ol>
${dialogRows}
    </ol>
  </section>
${rows}
  </body>
</html>
`;
}

// --- entry point ------------------------------------------------------------

if (!existsSync(ARTIFACT)) {
  console.error(`No launcher artifact at ${ARTIFACT}.`);
  console.error('Build one first: node scripts/build-launcher.mjs [destination]');
  process.exit(1);
}

const filter = process.argv.slice(2).filter((arg) => !arg.startsWith('-') && !arg.includes('='));
const sheets = filter.length > 0 ? SHEETS.filter((sheet) => filter.some((word) => sheet.id.includes(word))) : SHEETS;
if (sheets.length === 0) {
  console.error(`No sheet matches ${filter.join(', ')}. Sheets: ${SHEETS.map((sheet) => sheet.id).join(', ')}`);
  process.exit(1);
}

// Which font the sheets' names will be drawn with, said once here rather than only in the
// warning a failed label attempt prints: a deck with no names is worth looking at, but the
// reason should be in the log rather than in somebody's reading of ImageMagick's error.
console.log(SHEET_FONT ? `Sheet labels: ${SHEET_FONT}` : 'Sheet labels: none found, so sheets will be tiled without names.');

/*
 * Only the panes this run is about to redraw are deleted, and a sheet that does not run
 * keeps its own `sheet-<id>.png`. Both used to go.
 *
 * A filtered run is a look at one sheet, not a statement that the others stopped existing,
 * and the two files this replaces made it read as one: `raw/` was emptied, so the other
 * sheets could not be re-tiled either, and the contact page — the one page anybody opens —
 * came back two sheets wide. That is a run that says the launcher has no credential manager
 * and no sync workflow, because the run that would have shown them was filtered.
 */
const redraw = new Set(sheets.flatMap((sheet) => sheet.panes.map((pane) => pane.name)));
await mkdir(RAW_DIR, { recursive: true });
for (const name of await readdir(RAW_DIR).catch(() => [])) {
  if (!redraw.has(name.replace(/(-unreached)?\.png$/, ''))) await rm(join(RAW_DIR, name), { force: true });
}

/** The sheets this run is not shooting, each with the picture it keeps instead. */
const kept = [];
for (const sheet of SHEETS) {
  if (sheets.includes(sheet)) continue;
  const file = join(OUT_DIR, `sheet-${sheet.id}.png`);
  kept.push({ sheet, at: existsSync(file) ? (await stat(file)).mtime : null });
}

// Serves this run's artifact and the instance's CGI, so the self-host backup flow
// has somewhere to be driven. One for the run: the panes that use it each start
// from a fresh page, and the flow resets its own authorization on every code.
stub = await startSelfHostStub({ artifact: ARTIFACT });

/** How every pane's browser starts. A pane that asks for a language adds one argument. */
const LAUNCH = {
  headless: process.env.GALLERY_HEADED === '1' ? false : 'new',
  args: ['--no-sandbox', '--disable-setuid-sandbox']
};
const browser = await puppeteer.launch(LAUNCH);

/*
 * Browsers of their own for the panes that ask for a language by having one rather than by
 * asking for it on the URL. `navigator.languages` is the browser's own setting and no page
 * can reach it, so the only honest way to photograph detection is to launch a browser that
 * is already speaking the language. One per tag, since a sheet may want more than one.
 *
 * Two flags, because one is not enough and which one moves what is not obvious:
 *
 *   --lang          the browser's own UI locale. It is what Windows Chrome also reads
 *                   `navigator.languages` from, which is why a single `--lang` looked
 *                   sufficient while the deck only ran on the developer's machine.
 *   --accept-lang   the language list a *page* is told, which is the one the launcher
 *                   reads. On Linux headless Chrome this is the only one of the two that
 *                   moves `navigator.languages` at all: measured on Chrome 148 with the
 *                   launcher's own artifact, `--lang=es-ES` alone leaves the page reading
 *                   `en-US` — which is exactly how the Spanish sheet failed on a runner
 *                   while passing here.
 *
 * Both are passed rather than only the second, so the two halves of "a browser that speaks
 * Spanish" stay in step on every platform. One tag per browser, keyed by the tag.
 */
const detectedBrowsers = new Map();
async function browserFor(pane) {
  if (!pane.detect) return browser;
  if (!detectedBrowsers.has(pane.detect)) {
    detectedBrowsers.set(
      pane.detect,
      await puppeteer.launch({
        ...LAUNCH,
        args: [...LAUNCH.args, `--lang=${pane.detect}`, `--accept-lang=${pane.detect}`]
      })
    );
  }
  return detectedBrowsers.get(pane.detect);
}

const results = {};
const failures = [];
/*
 * Which panes claim each dialog — read off the sheets, not off the run.
 *
 * The walk is what proves a claim for a pane that runs (`runPane` throws when a pane's
 * dialog is not in the DOM before it takes its picture), but the *report* has to describe
 * the launcher rather than the run: accumulated from the run, a filtered gallery reported
 * ten dialogs with no pane at all, which is a fact about the filter and reads as a fact
 * about the app. Taken from the sheets, the report is the same document either way, and
 * says which of its claims this run re-walked.
 */
const claimedDialogs = new Map();
for (const sheet of SHEETS) {
  for (const pane of sheet.panes) {
    if (pane.modal) {
      claimedDialogs.set(pane.modal, [...(claimedDialogs.get(pane.modal) ?? []), pane.name]);
    }
  }
}
let drawn = 0;

try {
  for (const sheet of sheets) {
    results[sheet.id] = [];
    const files = [];
    for (const pane of sheet.panes) {
      try {
        const { errors, text } = await runPane(await browserFor(pane), pane);
        files.push(join(RAW_DIR, `${pane.name}.png`));
        results[sheet.id].push({ pane, text });
        drawn += 1;
        const flag = errors.length > 0 ? `  (${errors.length} console error${errors.length === 1 ? '' : 's'})` : '';
        console.log(`  ✓ ${pane.name}${flag}`);
        for (const error of errors) console.log(`      ${error}`);
      } catch (error) {
        failures.push(`${pane.name}: ${error.message.split('\n')[0]}`);
        console.error(`  ✗ ${pane.name}:${error.message.startsWith('Waiting for') ? '' : ` ${error.message.split('\n')[0]}`}`);
        for (const line of error.message.split('\n').slice(1)) console.error(`   ${line}`);
      }
    }
    if (files.length > 0) {
      const sheetPath = await montage(sheet, files);
      console.log(`  → ${sheetPath} (${files.length} panes)`);
    }
  }
} finally {
  await browser.close();
  for (const extra of detectedBrowsers.values()) await extra.close();
  await stub.close();
}

const coverage = coverageReport(await namedRegions(), claimedDialogs, kept);
await writeFile(join(OUT_DIR, 'index.html'), contactPage(sheets, kept, results, ARTIFACT, coverage), 'utf8');
await writeFile(join(OUT_DIR, 'copy-deck.md'), copyDeck(sheets, results, kept), 'utf8');
await writeFile(join(OUT_DIR, 'modal-coverage.md'), coverage.text, 'utf8');
/*
 * The same deck as data, for the one reader that is not a person: the release
 * pipeline composes a pull request body out of this, and it needs the sheets in
 * reading order with the panes that landed on each. In reading order rather than
 * run order (a filtered run draws a subset), and only the sheets that have a
 * picture now, so the file describes what exists instead of what was planned.
 */
const indexable = SHEETS.filter(
  (sheet) => results[sheet.id] !== undefined || kept.some((entry) => entry.sheet === sheet)
);
await writeFile(
  join(OUT_DIR, 'sheets.json'),
  `${JSON.stringify(
    {
      artifact: ARTIFACT,
      sheets: indexable.map((sheet) => ({
        id: sheet.id,
        title: sheet.title,
        file: `sheet-${sheet.id}.png`,
        panes: (results[sheet.id] ?? []).map((entry) => entry.pane.name)
      }))
    },
    null,
    2
  )}\n`,
  'utf8'
);
console.log(`\n${drawn} pane${drawn === 1 ? '' : 's'} drawn across ${sheets.length} sheet${sheets.length === 1 ? '' : 's'}.`);
if (kept.length > 0) {
  const names = kept.map((entry) => entry.sheet.id).join(', ');
  const missing = kept.filter((entry) => entry.at === null);
  console.log(`Sheets not re-shot, keeping their last picture: ${names}.`);
  console.log(`A bare \`npm run gallery\` re-shoots all ${SHEETS.length} sheets.`);
  for (const entry of missing) console.error(`! ${entry.sheet.id} has no picture at all yet — run the gallery whole.`);
}
for (const group of coverage.groups) {
  console.log(
    `${group.label}: ${group.drawn} of ${group.total} drawn by a pane — ` +
      `${group.gaps} with a reason, ${group.unexplained.length} with none.`
  );
}
for (const id of coverage.unexplained) {
  console.error(`! ${id} is in the launcher, in no pane, and explained nowhere — add a pane, or say why in UNPHOTOGRAPHED`);
}
for (const entry of coverage.stale) {
  console.error(`! ${entry.id} is claimed by ${entry.panes.join(', ')}, but the source declares no such dialog`);
}
console.log(`Coverage: ${join(OUT_DIR, 'modal-coverage.md')}`);
console.log(`Artifact: ${ARTIFACT}`);
console.log(`Open ${join(OUT_DIR, 'index.html')} for the lot.`);
if (failures.length > 0) {
  console.error(`\n${failures.length} pane${failures.length === 1 ? '' : 's'} never reached the state asked for:`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
