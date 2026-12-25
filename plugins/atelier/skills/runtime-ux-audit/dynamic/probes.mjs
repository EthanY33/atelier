/**
 * Probes for the dynamic pass: interactions (INP and LoAF), dialog focus,
 * bfcache, reflow, text spacing, keyboard focus and reduced motion, plus the
 * sanitizers that turn page-supplied data into DynamicFacts.
 *
 * Everything read back from the page is untrusted: page code runs in the same
 * realm as the init scripts, so every value is type-checked, capped and
 * rounded here before it reaches the rules.
 */
import { fileURLToPath } from 'node:url';
import { summarizeInteractions } from './inp.mjs';

export const DEVICE = 'Pixel 7';
export const CPU_THROTTLE = 4;
/**
 * Full Chromium (new headless) restores pages from the back/forward cache;
 * the headless shell and Playwright's default --disable-back-forward-cache
 * switch never do.
 */
export const LAUNCH_OPTIONS = Object.freeze({ channel: 'chromium', ignoreDefaultArgs: ['--disable-back-forward-cache'] });

const MAX_ENTRIES = 5000;
const MAX_LOAF = 2000;
const MAX_SCRIPTS = 50;
const MAX_GROUPS = 20;
const MAX_VT_NAMES = 100;
const MAX_IGNORES = 20;
const TAP_TIMEOUT_MS = 1500;
const CLICK_TIMEOUT_MS = 750;
const DIALOG_OPEN_MS = 1000;
const DIALOG_CLOSE_WAIT_MS = 300;
const DIALOG_EXIT_MS = 700;
const PAGESHOW_WAIT_MS = 5000;
const NAVIGATION_SWAP_MS = 5000;
const BLANK_WAIT_MS = 500;
/** What a load or a call fails with when the page goes somewhere by itself meanwhile. */
const WENT_AWAY = /net::ERR_ABORTED|interrupted by another navigation|context was destroyed/;
/** SC 1.4.10 asks for 320 x 256 CSS px: a 1280 x 1024 window at 400% zoom. */
const REFLOW_VIEWPORT = Object.freeze({ width: 320, height: 256 });
/** Far more than a report shows: data-atelier-ignore applies later, and ignored elements must not crowd out the rest. */
const MAX_LISTED = 200;
const SETTLE_POLL_MS = 100;
const SETTLE_POLLS = 10;
const MOTION_JS = fileURLToPath(new URL('./browser/motion.js', import.meta.url));
const MOTION_KINDS = new Set(['animation', 'transition', 'script']);
const MOTION_SCREENS = 10;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v, max = 1000) => (typeof v === 'string' ? (v.length > max ? v.slice(0, max) : v) : null);
const fin = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const int = (v) => (fin(v) === null ? null : Math.round(v));
const dec2 = (v) => (fin(v) === null ? 0 : Math.round(v * 100) / 100);
const ANSI = /\u001b\[[0-9;]*m/g;

/**
 * One line of an error, whitespace-collapsed, ANSI-free and capped at 300 chars.
 * @param {unknown} err
 * @param {(s: string) => string} [scrub] - e.g. strip the loopback origin
 */
export function errorMessage(err, scrub = (s) => s) {
  const raw = err instanceof Error ? err.message : String(err);
  const first = String(raw).replace(ANSI, '').split('\n').map((s) => s.trim()).find(Boolean) ?? 'unknown error';
  const s = scrub(first).replace(/\s+/g, ' ').trim() || 'unknown error';
  return s.length > 300 ? `${s.slice(0, 297)}...` : s;
}

/**
 * What data-atelier-ignore says on an element and around it, for the fact about
 * that element. The page side read it (__atelierIgnores). Nothing without a marker.
 */
function marks(raw) {
  const ignore = arr(raw.ignore).filter((ids) => typeof ids === 'string').slice(0, MAX_IGNORES).map((ids) => str(ids));
  return ignore.length > 0 ? { ignore } : {};
}

/** Validate the object window.__atelierSweep returned. */
export function cleanSweep(raw, maxInteractive = 500) {
  if (!isObj(raw)) throw new Error('the DOM sweep returned no data');
  const rect = (r) => ({ x: dec2(r?.x), y: dec2(r?.y), width: dec2(r?.width), height: dec2(r?.height) });
  const interactive = arr(raw.interactive).filter(isObj).slice(0, maxInteractive).map((e) => ({
    selector: str(e.selector) ?? '',
    tag: str(e.tag, 64) ?? '',
    role: str(e.role, 64),
    type: str(e.type, 64),
    text: str(e.text, 60) ?? '',
    rect: rect(e.rect),
    visible: e.visible === true,
    disabled: e.disabled === true,
    inlineInText: e.inlineInText === true,
    ...marks(e),
  }));
  return {
    interactive,
    interactiveTruncated: raw.interactiveTruncated === true || arr(raw.interactive).length > maxInteractive,
    repeatedGroups: arr(raw.repeatedGroups).filter(isObj).slice(0, MAX_GROUPS).map((g) => ({
      parentSelector: str(g.parentSelector) ?? '',
      signature: str(g.signature, 300) ?? '',
      count: Math.max(0, int(g.count) ?? 0),
      belowFoldCount: Math.max(0, int(g.belowFoldCount) ?? 0),
      contentVisibility: g.contentVisibility === true,
      ...marks(g),
    })),
    viewTransitionNames: arr(raw.viewTransitionNames).filter(isObj).slice(0, MAX_VT_NAMES).map((v) => ({
      name: str(v.name, 300) ?? '',
      selectors: arr(v.selectors).filter((s) => typeof s === 'string').slice(0, 5).map((s) => str(s)),
      ...marks(v),
    })),
  };
}

const px = (v) => Math.max(0, int(v) ?? 0);

/** Validate the object window.__atelierLayout.reflow() returned. */
export function cleanReflow(raw) {
  if (!isObj(raw)) throw new Error('the reflow probe returned no data');
  return {
    viewport: { ...REFLOW_VIEWPORT },
    clientWidth: px(raw.clientWidth),
    scrollWidth: px(raw.scrollWidth),
    vertical: raw.vertical === true,
    clipped: raw.clipped === true,
    offenders: arr(raw.offenders).filter(isObj).slice(0, MAX_LISTED).map((o) => ({
      selector: str(o.selector) ?? '',
      tag: str(o.tag, 64) ?? '',
      widthPx: px(o.width),
      pastPx: px(o.past),
      text: o.text === true,
      exempt: o.exempt === true,
      ...marks(o),
    })),
  };
}

/** Validate the object window.__atelierLayout.spacing() returned. */
export function cleanTextSpacing(raw) {
  if (!isObj(raw)) throw new Error('the text spacing probe returned no data');
  return {
    clipped: arr(raw.clipped).filter(isObj).slice(0, MAX_LISTED).map((b) => ({
      selector: str(b.selector) ?? '',
      tag: str(b.tag, 64) ?? '',
      text: str(b.text, 60) ?? '',
      cutPx: px(b.cut),
      shortened: b.shortened === true,
      cutBefore: b.cutBefore === true,
      ...marks(b),
    })),
  };
}

/** Validate the object window.__atelierKeyboard.results() returned. */
export function cleanKeyboard(raw) {
  if (!isObj(raw)) throw new Error('the keyboard probe returned no data');
  const list = (stops, rest) => arr(stops).filter(isObj).slice(0, MAX_LISTED).map((s) => ({
    selector: str(s.selector) ?? '',
    tag: str(s.tag, 64) ?? '',
    text: str(s.text, 60) ?? '',
    ...rest(s),
    ...marks(s),
  }));
  return {
    stops: px(raw.stops),
    obscured: list(raw.obscured, (s) => ({ coveredBy: str(s.coveredBy) ?? '', opaque: s.opaque === true })),
    noIndicator: list(raw.noIndicator, (s) => ({ seen: s.seen === true })),
  };
}

/** Validate the object window.__atelierMotion.results() returned. */
export function cleanMotion(raw) {
  if (!isObj(raw)) throw new Error('the motion probe returned no data');
  return {
    animations: arr(raw.animations).filter(isObj).slice(0, MAX_LISTED).map((a) => ({
      selector: str(a.selector) ?? '',
      pseudoElement: str(a.pseudoElement, 60),
      kind: MOTION_KINDS.has(a.kind) ? a.kind : 'script',
      name: str(a.name, 60) ?? '',
      durationMs: px(a.duration),
      infinite: a.infinite === true,
      ...marks(a),
    })),
  };
}

/** Validated Event Timing entries (unrounded, for summarizeInteractions). */
export function cleanEntries(events, max = MAX_ENTRIES) {
  const out = [];
  for (const e of arr(events)) {
    if (out.length >= max) break;
    if (!isObj(e)) continue;
    const interactionId = fin(e.interactionId);
    const startTime = fin(e.startTime);
    const duration = fin(e.duration);
    if (!interactionId || startTime === null || duration === null) continue;
    out.push({
      interactionId,
      name: str(e.name, 64) ?? '',
      target: str(e.target),
      startTime,
      duration,
      processingStart: fin(e.processingStart) ?? startTime,
      processingEnd: fin(e.processingEnd) ?? startTime,
      ...marks(e),
    });
  }
  return out;
}

const roundEntry = (e) => ({
  interactionId: Math.round(e.interactionId),
  name: e.name,
  target: e.target,
  startTime: Math.round(e.startTime),
  duration: Math.round(e.duration),
  processingStart: Math.round(e.processingStart),
  processingEnd: Math.round(e.processingEnd),
});

/**
 * Validated Long Animation Frames with display URLs.
 * @param {unknown} frames
 * @param {(url: string) => string} [display] - served or absolute URL -> display string
 * @param {(s: string) => string} [scrub] - applied to invokers that are not a bare URL
 */
export function cleanLoaf(frames, display = (u) => u, scrub = (s) => s, max = MAX_LOAF) {
  const out = [];
  const invoker = (v) => {
    const s = str(v) ?? '';
    return /^https?:\/\/\S+$/i.test(s) ? display(s) : scrub(s);
  };
  for (const f of arr(frames)) {
    if (out.length >= max) break;
    if (!isObj(f)) continue;
    const startTime = int(f.startTime);
    if (startTime === null) continue;
    out.push({
      startTime,
      durationMs: int(f.duration) ?? 0,
      blockingDurationMs: int(f.blockingDuration) ?? 0,
      scripts: arr(f.scripts).filter(isObj).slice(0, MAX_SCRIPTS).map((s) => ({
        invoker: invoker(s.invoker),
        invokerType: str(s.invokerType, 64) ?? '',
        sourceURL: str(s.sourceURL) ? display(str(s.sourceURL)) : '',
        sourceFunctionName: str(s.sourceFunctionName, 300) ?? '',
        sourceCharPosition: int(s.sourceCharPosition) ?? -1,
        durationMs: int(s.duration) ?? 0,
        forcedStyleAndLayoutDurationMs: int(s.forcedStyleAndLayoutDuration) ?? 0,
      })),
    });
  }
  return out;
}

/** Wait two animation frames (bounded, so a throttled page cannot hang the probe). */
export async function doubleRaf(page) {
  await page.evaluate(() => new Promise((resolve) => {
    const t = setTimeout(resolve, 1000);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      clearTimeout(t);
      resolve();
    }));
  }));
}

/**
 * Navigate to url, wait for load and two frames. Once more when a navigation of
 * the page itself breaks that off: some pages load themselves again on a first
 * visit.
 */
export async function freshLoad(page, url) {
  const load = async () => {
    // Off the document before this one first: to a url with a fragment the page would only jump within it, and it
    // can be on its way somewhere itself. When it gets there first, the blank page comes a moment later or not at all.
    for (let i = 0; i < 3 && page.url() !== 'about:blank'; i++) {
      await page.goto('about:blank').catch(() => page.waitForURL('about:blank', { timeout: BLANK_WAIT_MS })).catch(() => {});
    }
    const res = await page.goto(url, { waitUntil: 'load' }).catch(async (err) => {
      // goto() fails before Chromium has its error page up, and that page would interrupt the load after this one.
      if (/net::ERR_(?!ABORTED)/.test(err.message)) {
        await page.waitForURL(/^chrome-error:/, { waitUntil: 'commit', timeout: NAVIGATION_SWAP_MS }).catch(() => {});
      }
      throw err;
    });
    if (res && res.status() >= 400) throw new Error(`the page answered Chromium with HTTP ${res.status()}, so it was not probed`);
    await doubleRaf(page);
  };
  await load().catch((err) => {
    if (!WENT_AWAY.test(err.message)) throw err;
    return load();
  });
}

/** Give content that scripts add after the load event time to arrive; some pages never go idle. */
export const networkIdle = (page) => page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

/** The document that a probe worked on is gone. */
class NavigatedError extends Error {}

/**
 * Call the page side of a probe, the object window[api], one function at a
 * time. The document can go away under a call, or another one can be there
 * already: a new load, or an error page. Each answers null then, because its
 * start() was not called, and so does start() while the document is loading.
 */
const pageSide = (page, api, probe) => async (name) => {
  const value = await page.evaluate(([key, fn]) => (window[key] ? window[key][fn]() : null), [api, name]).catch((err) => {
    if (/context was destroyed/.test(err.message)) return null;
    throw err;
  });
  if (value === null) throw new NavigatedError(`the page navigated while the ${probe} probe ran, so its result was dropped`);
  return value;
};

/**
 * Run a probe on the document that is there. Some pages load themselves again
 * when the window or a setting changes, or on a first visit once a service
 * worker takes over: then once more, on the new document, unless that is
 * another page or the server answered with an error.
 */
async function onOneDocument(page, run) {
  const address = () => page.url().split('#')[0];
  const own = address();
  return run().catch(async (err) => {
    if (!(err instanceof NavigatedError)) throw err;
    // Not waitForLoadState('load'): this early it still answers for the document that is gone.
    await page.waitForFunction(() => document.readyState === 'complete').catch(() => { throw err; });
    await networkIdle(page);
    const status = await page.evaluate(() => performance.getEntriesByType('navigation')[0].responseStatus).catch(() => { throw err; });
    if (address() !== own || status >= 400) throw err;
    return run();
  });
}

/** Event Timing and LoAF data since windowStart, or null when this is not the measured document. */
async function harvest(page) {
  try {
    return await page.evaluate(() => window.__atelierProbe.harvest());
  } catch {
    return null;
  }
}

/** Still on the document whose measurement window was opened. */
async function sameDocument(page) {
  try {
    return await page.evaluate(() => !!window.__atelierUx && window.__atelierUx.windowStart !== null);
  } catch {
    return false;
  }
}

/** After a main-frame navigation request, wait (bounded) until the old document is gone. */
async function waitForDocumentSwap(page) {
  await page
    .waitForFunction(() => !window.__atelierUx || window.__atelierUx.windowStart === null, null, { timeout: NAVIGATION_SWAP_MS })
    .catch(() => {});
}

async function activePath(page) {
  return str(await page.evaluate(() => window.__atelierProbe.activePath()));
}

async function tapOrClick(locator) {
  try {
    await locator.tap({ timeout: TAP_TIMEOUT_MS });
    return 'tap';
  } catch {
    // fall back to a mouse click
  }
  try {
    await locator.click({ timeout: CLICK_TIMEOUT_MS });
    return 'click';
  } catch {
    return null;
  }
}

async function resetAfterInteraction(page) {
  try {
    await doubleRaf(page);
    await page.keyboard.press('Escape');
    await doubleRaf(page);
  } catch {
    // a navigation interrupted the reset; sameDocument() reports it
  }
}

/**
 * Interaction probe under CPU throttling: Tab presses, then taps on up to
 * maxTaps safe candidates. Returns DynamicFacts.interactions.
 * @param {import('playwright').Page} page - already on the target
 * @param {import('playwright').BrowserContext} context
 * @param {{ targetUrl: string, limits: object, errors: object[], display?: (u: string) => string, scrub?: (s: string) => string }} opts
 */
export async function runInteractions(page, context, { targetUrl, limits, errors, display = (u) => u, scrub = (s) => s, onTarget = () => {} }) {
  const attempted = [];
  let snapshot = null;
  let cdp = null;
  // A tap can start a navigation that has not committed by the time the
  // reset finishes; a main-frame navigation request says to wait for it.
  let navRequested = false;
  const onRequest = (req) => {
    try {
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) navRequested = true;
    } catch {
      // detached frame
    }
  };
  page.on('request', onRequest);
  const leftPage = async (target) => {
    errors.push({ probe: 'interactions', message: errorMessage(`navigated-away: tapping ${target} left the page; tapping stopped`, scrub) });
    await page.waitForLoadState('load').catch(() => {});
    await freshLoad(page, targetUrl).catch(() => {});
  };
  try {
    cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_THROTTLE });
    // Settle: the first interaction after a throttle change is otherwise
    // dominated by pending load work (measured 416 ms on a trivial page).
    await page.waitForTimeout(limits.settleMs);
    await doubleRaf(page);
    onTarget();
    const opened = await page.evaluate((origin) => {
      if (location.origin !== origin) return false;
      window.__atelierUx.windowStart = performance.now();
      return true;
    }, new URL(targetUrl).origin);
    if (!opened) throw new Error('the page left the audited origin before the interaction probe started, so it was not driven');

    let active = await activePath(page);
    for (let i = 0; i < limits.maxTabs; i++) {
      await page.keyboard.press('Tab');
      attempted.push({ kind: 'key', target: active ?? 'document' });
      await doubleRaf(page);
      active = await activePath(page);
    }

    let navigatedAway = false;
    let candidates = [];
    if (await sameDocument(page)) {
      candidates = arr(await page.evaluate((max) => window.__atelierProbe.tapCandidates(max), limits.maxTaps))
        .filter((t) => typeof t === 'string' && t !== '')
        .slice(0, limits.maxTaps);
    } else {
      navigatedAway = true;
      await leftPage('the Tab key');
    }
    let last = null;
    for (const target of candidates) {
      snapshot = (await harvest(page)) ?? snapshot;
      const locator = page.locator(target);
      if ((await locator.count().catch(() => 0)) !== 1) continue;
      navRequested = false;
      const kind = await tapOrClick(locator);
      if (kind) {
        attempted.push({ kind, target: str(target) });
        last = target;
      }
      await resetAfterInteraction(page);
      if (navRequested) await waitForDocumentSwap(page);
      if (!(await sameDocument(page))) {
        navigatedAway = true;
        await leftPage(target);
        break;
      }
    }
    if (!navigatedAway) {
      await page.waitForTimeout(500);
      if (await sameDocument(page)) snapshot = (await harvest(page)) ?? snapshot;
      else if (last) await leftPage(last);
    }
  } finally {
    page.off('request', onRequest);
    if (cdp) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {});
      await cdp.detach().catch(() => {});
    }
  }

  const entries = cleanEntries(snapshot?.events);
  const interactionCount = fin(snapshot?.interactionCount) === null ? null : Math.round(snapshot.interactionCount);
  return {
    attempted,
    entries: entries.map(roundEntry),
    interactionCount,
    // No harvest at all means nothing was measured, which is not "all under 16 ms".
    inp: summarizeInteractions(entries, interactionCount, { attempted: snapshot ? attempted.length : 0 }),
    loaf: snapshot && Array.isArray(snapshot.loaf) ? cleanLoaf(snapshot.loaf, display, scrub) : null,
  };
}

async function probeDialog(page, { trigger, ...marked }) {
  const entry = { trigger, opened: false, closed: false, closeMethod: null, activeAfterClose: null, restoredToTrigger: false, ...marked };
  const focused = await page.evaluate((p) => window.__atelierProbe.focusTrigger(p), trigger);
  if (focused !== true) return entry;
  await page.evaluate(() => window.__atelierProbe.snapshotOpen());
  await page.keyboard.press('Enter');
  entry.opened = await page
    .waitForFunction(() => window.__atelierProbe.newOpenSurface() !== null, null, { timeout: DIALOG_OPEN_MS, polling: 'raf' })
    .then(() => true, () => false);
  if (!entry.opened) return entry;

  await doubleRaf(page);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(DIALOG_CLOSE_WAIT_MS);
  // An exit animation can outlast the wait; clicking close then would move focus itself.
  await page
    .waitForFunction(() => window.__atelierProbe.currentOpen() !== true, null, { timeout: DIALOG_EXIT_MS, polling: 50 })
    .catch(() => {});
  let open = (await page.evaluate(() => window.__atelierProbe.currentOpen())) === true;
  let method = open ? null : 'escape';
  if (open) {
    const close = str(await page.evaluate(() => window.__atelierProbe.closeCandidate()));
    if (close) {
      await page.locator(close).first().click({ timeout: DIALOG_OPEN_MS }).catch(() => {});
      await page.waitForTimeout(DIALOG_CLOSE_WAIT_MS);
      open = (await page.evaluate(() => window.__atelierProbe.currentOpen())) === true;
      if (!open) method = 'close-button';
    }
  }
  entry.closed = !open;
  entry.closeMethod = method;
  if (entry.closed) {
    const state = await page.evaluate(() => window.__atelierProbe.focusState());
    entry.activeAfterClose = str(state?.active);
    entry.restoredToTrigger = state?.restored === true;
  }
  // The page can navigate while its dialog is open or closing (a refused
  // navigation leaves Chromium's error page). A new document has a fresh
  // probe object, so what was read there says nothing about this dialog.
  const sameDoc = await page.evaluate((p) => !!window.__atelierProbe && window.__atelierProbe.triggerPath === p, trigger).catch(() => false);
  if (!sameDoc) throw new Error('the page navigated while the dialog probe ran, so the result for this trigger was dropped');
  return entry;
}

/**
 * Dialog focus probe: for each trigger (fresh load each), focus it, press
 * Enter, close the surface that opened (Escape, else a close control) and
 * record where focus landed. Returns DynamicFacts.dialogs.
 * @param {import('playwright').Page} page
 * @param {string} targetUrl
 * @param {{ limits: object, errors: object[], scrub?: (s: string) => string }} opts
 */
export async function probeDialogs(page, targetUrl, { limits, errors, scrub = (s) => s }) {
  await freshLoad(page, targetUrl);
  const triggers = arr(await page.evaluate((max) => window.__atelierProbe.dialogTriggers(max), limits.maxDialogTriggers))
    .filter((t) => isObj(t) && str(t.trigger))
    .slice(0, limits.maxDialogTriggers)
    .map((t) => ({ trigger: str(t.trigger), ...marks(t) }));
  const out = [];
  for (let i = 0; i < triggers.length; i++) {
    try {
      if (i > 0) await freshLoad(page, targetUrl);
      out.push(await probeDialog(page, triggers[i]));
    } catch (err) {
      errors.push({ probe: 'dialogs', message: errorMessage(err, scrub) });
    }
  }
  return out;
}

/**
 * bfcache probe: load, navigate to about:blank, go back, and read whether the
 * page was restored (pageshow persisted) or why not (notRestoredReasons).
 * @param {import('playwright').Page} page
 * @param {string} targetUrl
 * @param {{ limits: object }} opts
 * @returns {Promise<{ supported: boolean, restored: boolean|null, reasons: string[] }>}
 */
export async function probeBfcache(page, targetUrl, { limits }) {
  await freshLoad(page, targetUrl);
  await page.goto('about:blank', { waitUntil: 'load' });
  // A restore fires no load event, so wait for the commit and then pageshow.
  await page.goBack({ waitUntil: 'commit' });
  const shown = () => !!window.__atelierUx && window.__atelierUx.pageshow.length > 0;
  try {
    await page.waitForFunction(shown, null, { timeout: PAGESHOW_WAIT_MS });
  } catch {
    // A slow page that was not restored is still loading: give it the navigation budget.
    await page.waitForLoadState('load', { timeout: limits.navigationTimeoutMs });
    await page.waitForFunction(shown, null, { timeout: 2000 });
  }
  const r = await page.evaluate(() => window.__atelierProbe.bfcacheState());
  const reasons = [...new Set(arr(r?.reasons).filter((x) => typeof x === 'string').map((x) => str(x, 200)))].sort();
  return {
    supported: r?.supported === true,
    restored: typeof r?.restored === 'boolean' ? r.restored : null,
    reasons: reasons.slice(0, 50),
  };
}

/**
 * Wait, at most 1 s, until the page has settled in its viewport: it fits, and
 * two reads in a row agree. A page that is too wide gets the whole second, as
 * many scripts answer a resize only after a pause.
 */
async function settleLayout(page, call) {
  let last = await call('overflow');
  for (let i = 0; i < SETTLE_POLLS; i++) {
    await page.waitForTimeout(SETTLE_POLL_MS);
    const now = await call('overflow');
    if (now === last && now <= 1) return;
    last = now;
  }
}

/**
 * Reflow probe: lay the page out 320 CSS px wide and list what makes it wider
 * than that. The viewport is put back even when the measurement fails.
 * Returns DynamicFacts.reflow.
 * @param {import('playwright').Page} page - already on the target
 */
export async function probeReflow(page) {
  const normal = page.viewportSize();
  const call = pageSide(page, '__atelierLayout', 'reflow');
  try {
    return cleanReflow(await onOneDocument(page, async () => {
      await call('start');
      await page.setViewportSize(REFLOW_VIEWPORT);
      await settleLayout(page, call);
      return call('reflow');
    }));
  } finally {
    await page.setViewportSize(normal);
  }
}

/**
 * Text spacing probe: list the boxes that cut text off only once the WCAG
 * text spacing applies. Returns DynamicFacts.textSpacing.
 * @param {import('playwright').Page} page - already on the target, at its normal viewport
 */
export async function probeTextSpacing(page) {
  const call = pageSide(page, '__atelierLayout', 'text-spacing');
  return cleanTextSpacing(await onOneDocument(page, async () => {
    await call('start');
    return call('spacing');
  }));
}

/**
 * Keyboard probe: press Tab until focus is back where it has been, at most
 * maxTabs times, then Shift+Tab as many times. Both ways are needed: Chromium
 * moves a control that is off screen to the middle of it, so Tab hardly ever
 * ends under a sticky header, and Shift+Tab does. Returns
 * DynamicFacts.keyboard.
 * @param {import('playwright').Page} page - already on the target
 * @param {number} maxTabs
 */
export async function probeKeyboard(page, maxTabs) {
  const call = pageSide(page, '__atelierKeyboard', 'keyboard');
  const press = async (key) => {
    // After the last control the browser window takes focus, and now and then it hands it straight back.
    await page.bringToFront();
    await page.keyboard.press(key);
    return call('visit');
  };
  return cleanKeyboard(await onOneDocument(page, async () => {
    await call('start');
    let presses = 0;
    for (let back = false; !back && presses < maxTabs; presses++) back = await press('Tab');
    for (let i = 0; i < presses; i++) await press('Shift+Tab');
    return call('results');
  }));
}

/**
 * Reduced-motion probe: load the page with prefers-reduced-motion: reduce and
 * scroll down at most ten screens, so that what a page reveals on the way
 * starts. motion.js, which only this load gets, lists what moves meanwhile.
 * The scrolling stops at motionTimeoutMs; what was found by then counts. The
 * page has its normal setting back afterwards, also after a failure. Returns
 * DynamicFacts.motion.
 * @param {import('playwright').Page} page
 * @param {string} targetUrl
 * @param {{ limits: object, errors: object[], scrub?: (s: string) => string, onTarget?: () => void }} opts - onTarget throws when the page has left the audited site since its load
 */
export async function probeMotion(page, targetUrl, { limits, errors, scrub, onTarget = () => {} }) {
  const call = pageSide(page, '__atelierMotion', 'motion');
  let script = null;
  try {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    script = await page.addInitScript({ path: MOTION_JS });
    await freshLoad(page, targetUrl);
    await networkIdle(page);
    onTarget();
    const { late, found } = await onOneDocument(page, async () => {
      await call('start');
      const end = Date.now() + limits.motionTimeoutMs;
      let late = false;
      for (let i = 0; i < MOTION_SCREENS && !late && (await call('scroll')); i++) late = Date.now() >= end;
      return { late, found: await call('results') };
    });
    const facts = cleanMotion(found);
    if (late) errors.push({ probe: 'motion', message: `scrolling took longer than ${limits.motionTimeoutMs} ms, so motion further down the page was not looked for` });
    if (found.failure) errors.push({ probe: 'motion', message: `not every animation could be looked at: ${errorMessage(found.failure, scrub)}` });
    return facts;
  } finally {
    await script?.dispose().catch(() => {});
    // The setting a new page has. Null would bring up the one of the operating system.
    await page.emulateMedia({ reducedMotion: 'no-preference' }).catch(() => {});
  }
}
