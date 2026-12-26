/*
 * atelier runtime-ux-audit init script, added after observers.js and sweep.js
 * (it uses window.__atelierCssPath, window.__atelierIgnores and
 * window.__atelierLabel from there). It defines, without running it,
 * window.__atelierKeyboard, the page side of the keyboard walk. The Node side
 * presses Tab and calls:
 *
 *   start()    once, before the first press
 *   visit()    after each press: what hides the element that has focus now
 *              (WCAG 2.4.11), and whether the one it left had shown its focus
 *              (WCAG 2.4.7). True once focus is back where it has been.
 *   results()  what the walk found
 *
 * start() returns null in a document that is still loading, and the other two
 * in one that it was not called in. It adds a constructed stylesheet that stops
 * smooth scrolling, transitions and animations, and leaves it there. Nothing
 * else changes the page. What a closed shadow root holds is not seen. The
 * global is non-enumerable.
 */
(() => {
  'use strict';
  if (Object.prototype.hasOwnProperty.call(window, '__atelierKeyboard')) return;

  // Captured before page code runs, so later monkey-patching cannot skew them.
  const cssPath = window.__atelierCssPath;
  const ignoresOf = window.__atelierIgnores;
  const labelOf = window.__atelierLabel;
  const gcs = window.getComputedStyle.bind(window);
  const raf = window.requestAnimationFrame.bind(window);
  const later = window.setTimeout.bind(window);
  const elQs = Element.prototype.querySelector;
  const rectOf = Element.prototype.getBoundingClientRect;
  const rectsOf = Element.prototype.getClientRects;
  const matchesSel = Element.prototype.matches;
  const checkVis = Element.prototype.checkVisibility;
  const Sheet = window.CSSStyleSheet;

  const STILL_FRAMES = 3;
  const SETTLE_MS = 500;
  const MAX_AROUND = 3; // boxes around a control that may show its focus
  const MAX_NEAR = 30; // elements in one group next to it or in it
  const OPAQUE = 0.9; // hides what is behind it, as in backdrop-filter-on-opaque-fill

  // What a script looks at right after a press must not depend on how far an animation has come.
  const AT_ONCE = '*, *::before, *::after { scroll-behavior: auto !important; transition-duration: 0s !important; transition-delay: 0s !important; '
    + 'animation-duration: 0s !important; animation-delay: 0s !important }';
  const CONTROL = 'a[href], area[href], button, input:not([type="hidden" i]), select, textarea, summary, iframe, [tabindex], [contenteditable]';
  // Focus shows by itself here (a caret, a player's controls) or where no script can look (a frame, the thumb of a slider).
  const NOT_JUDGED = 'input:not([type="button" i], [type="submit" i], [type="reset" i], [type="image" i], [type="file" i], '
    + '[type="checkbox" i], [type="radio" i]), textarea, area, iframe, object, embed, video, audio, canvas, '
    + '[aria-hidden="true" i], [aria-hidden="true" i] *';
  const PICTURE = 'img, video, canvas, iframe, object, embed';
  const COLOR = /\b(?:rgba?|lab|lch|oklab|oklch|color)\([^()]*\)/g;
  const LOOK = [
    'content', 'color', 'opacity', 'transform', 'translate', 'rotate', 'scale', 'filter', 'backdropFilter', 'clip', 'clipPath',
    'fill', 'stroke', 'strokeWidth', 'fontWeight', 'textShadow', 'animationName',
  ];
  const PLACE = ['top', 'left', 'width', 'height'];

  // The element around el: through the slot it is shown in, and out of its shadow tree.
  const parentOf = (el) => el.assignedSlot || el.parentElement || (el.parentNode && el.parentNode.host) || null;
  const isShown = (el) => checkVis.call(el, { opacityProperty: true, visibilityProperty: true });

  // The alpha of a computed color: rgba(0, 0, 0, 0.5) or oklch(0.6 0.2 250 / 0.5).
  function alphaOf(color) {
    const m = /(?:\/|^rgba\(.*,)\s*([\d.e-]+)\)$/.exec(color);
    return m ? Number(m[1]) : 1;
  }

  // Up to MAX_NEAR elements in el, open shadow trees included.
  function inside(el, found = []) {
    for (const root of [el.shadowRoot, el]) {
      for (let child = root && root.firstElementChild; child && found.length < MAX_NEAR; child = child.nextElementSibling) {
        found.push(child);
        inside(child, found);
      }
    }
    return found;
  }

  function hasSize(el) {
    const { width, height } = rectOf.call(el);
    return width > 0 && height > 0;
  }

  // ---- what hides the element that has focus ----

  // Points of each box of el as far as it is on screen, in n columns and rows from edge to edge. On a page that is
  // wider than the screen that is all of the window, since the screen moves along with focus.
  function pointsOf(el, n = 3) {
    const steps = (from, to) => Array.from({ length: n }, (_, i) => from + ((to - from) * i) / (n - 1));
    return [...rectsOf.call(el)].flatMap((r) => {
      const [left, right] = [Math.max(r.left, 0) + 1, Math.min(r.right, window.innerWidth) - 1];
      const [top, bottom] = [Math.max(r.top, 0) + 1, Math.min(r.bottom, window.innerHeight) - 1];
      if (left > right || top > bottom) return [];
      return steps(left, right).flatMap((x) => steps(top, bottom).map((y) => [x, y]));
    });
  }

  // The elements at a point, the topmost first, open shadow trees included.
  function stackAt(x, y, root = document) {
    return root.elementsFromPoint(x, y).filter((el) => el.getRootNode() === root)
      .flatMap((el) => (el.shadowRoot ? [...stackAt(x, y, el.shadowRoot), el] : [el]));
  }

  // The points of el, else of the first thing in it that shows: the box of a link around an icon can have no height.
  function spotsOf(el) {
    const flat = !hasSize(el);
    const shown = [el, ...inside(el)].find((x) => {
      // These are not in the stack, so their box has to do.
      const { pointerEvents, clip } = gcs(x);
      if ((x === el || flat) && (pointerEvents === 'none' || x.ownerSVGElement)) return clip === 'auto' && pointsOf(x).length > 0;
      // A page hides a control from view with a clip, on it or around it, that leaves a pixel: one point at most.
      let met = 0;
      return pointsOf(x, 5).some((point) => stackAt(...point).some((layer) => x.contains(layer)) && ++met > 1);
    });
    return shown ? pointsOf(shown) : [];
  }

  // How much of what is behind it a background hides, from 0 to 1. A picture may be see-through, so it is never sure.
  function fillOf(cs) {
    const color = alphaOf(cs.backgroundColor);
    const image = cs.backgroundImage;
    if (image === 'none' || color >= OPAQUE) return color;
    const colors = /url\(|image-set\(/.test(image) ? null : image.match(COLOR);
    return colors && cs.backgroundSize === 'auto' && colors.every((c) => alphaOf(c) >= OPAQUE) ? 1 : Math.max(color, 0.5);
  }

  function densityOf(el) {
    let density = Math.max(fillOf(gcs(el)), matchesSel.call(el, PICTURE) ? 0.5 : 0);
    for (let x = el; x && density > 0; x = parentOf(x)) density *= Number(gcs(x).opacity);
    return density;
  }

  // The fixed or sticky element that hides all of el, or null when one of the spots shows: { by, opaque }.
  function coverOf(el, spots) {
    if (spots.length === 0 || gcs(el).pointerEvents === 'none') return null;
    const lineage = new Set();
    for (let x = el; x; x = parentOf(x)) lineage.add(x);
    // The nearest fixed or sticky box that x is in and el is not. False when x is el or in it.
    const boxOf = (x) => {
      let box = null;
      for (; x && !lineage.has(x); x = parentOf(x)) if (!box && /^(fixed|sticky)$/.test(gcs(x).position)) box = x;
      return x === el ? false : box;
    };

    let by = null;
    let most = 0;
    let least = 1;
    for (const [x, y] of spots) {
      let through = 1;
      for (const layer of stackAt(x, y)) {
        const box = boxOf(layer);
        if (!box) break;
        const density = densityOf(layer);
        if (density > most) [most, by] = [density, box];
        through *= 1 - density;
      }
      least = Math.min(least, 1 - through);
      if (least <= 1 - OPAQUE) return null;
    }
    // The box of a link around a picture is a line of text high: look for the picture too.
    const shows = ([x, y]) => boxOf(stackAt(x, y)[0]) === false;
    if (!by || inside(el).some((child) => pointsOf(child).some(shows))) return null;
    return { by, opaque: least >= OPAQUE };
  }

  // ---- what shows that an element has focus ----

  const line = (cs, side) => {
    const [style, width, color] = ['Style', 'Width', 'Color'].map((part) => cs[side + part]);
    return style === 'none' || style === 'hidden' || parseFloat(width) === 0 || alphaOf(color) === 0 ? '' : `${style} ${width} ${color}`;
  };
  const shadows = (value) => value.split(/,(?![^()]*\))/).filter((shadow) => {
    const [color] = shadow.match(COLOR) || [''];
    return alphaOf(color) > 0 && /[1-9]/.test(shadow.replace(color, ''));
  }).join();

  // The look of an element as text. What paints nothing is left out: a see-through outline does not show focus.
  function lookOf(el, places) {
    if (!isShown(el)) return '';
    const parts = el.type === 'file' ? [null, '::file-selector-button'] : [null, '::before', '::after'];
    return parts.map((pseudo) => {
      const cs = gcs(el, pseudo);
      if (/^::(before|after)$/.test(pseudo) && /^(none|normal)$/.test(cs.content)) return '';
      return [
        ...['outline', 'borderTop', 'borderRight', 'borderBottom', 'borderLeft'].map((side) => line(cs, side)),
        shadows(cs.boxShadow),
        alphaOf(cs.backgroundColor) > 0 ? cs.backgroundColor : '',
        cs.backgroundImage === 'none' ? '' : `${cs.backgroundImage} ${cs.backgroundPosition} ${cs.backgroundSize}`,
        cs.textDecorationLine === 'none' ? '' : cs.textDecoration,
        ...[...LOOK, ...places].map((name) => cs[name]),
      ].join('; ');
    }).join('\n');
  }

  function around(el) {
    const found = [];
    for (let x = parentOf(el); x && x !== document.body && found.length < MAX_AROUND; x = parentOf(x)) found.push(x);
    return found;
  }

  // What stands on one side of el and of the boxes around it, up to the next control: from there on it belongs to that one.
  function beside(el, side) {
    const found = [];
    for (const start of [el, ...around(el)]) {
      for (let x = start[side]; x && found.length < MAX_NEAR; x = x[side]) {
        if (matchesSel.call(x, CONTROL) || elQs.call(x, CONTROL)) return found;
        found.push(x, ...inside(x));
      }
    }
    return found;
  }

  // The elements that a style for el:focus reaches: itself, its labels and what follows it, with all that is in them.
  const ownOf = (el) => new Set([el, ...(el.labels || [])].flatMap((x) => [x, ...inside(x)]).concat(beside(el, 'nextElementSibling')));

  // How everything near el looks: element -> text. An element that is out of sight itself shows nothing.
  function looksOf(el, seen) {
    const looks = new Map();
    for (const x of [...ownOf(el), ...beside(el, 'previousElementSibling')]) looks.set(x, lookOf(x, PLACE));
    // A box around it also grows and moves with the rest of its content.
    for (const x of around(el)) looks.set(x, lookOf(x, []));
    if (!seen) for (const x of [el, ...inside(el)]) looks.delete(x);
    return looks;
  }

  // Something near the stop looked different while it had focus, other than what next, which has it now, changes itself.
  function showedFocus({ el, seen, looks }, next) {
    const now = looksOf(el, seen);
    let theirs = new Set();
    if (next) theirs = next.contains(el) ? new Set([next]) : ownOf(next);
    theirs.delete(el);
    return [...new Set([...looks.keys(), ...now.keys()])].some((x) => !theirs.has(x) && (looks.get(x) || '') !== (now.get(x) || ''));
  }

  function isJudged(el) {
    if (matchesSel.call(el, NOT_JUDGED) || el.isContentEditable) return false;
    // A custom element may draw its focus in a closed shadow root.
    if (el.localName.includes('-') && !el.shadowRoot) return false;
    // Not when there is nothing to see: an empty link, or the guard at the end of a focus trap.
    return [el, ...inside(el), ...(el.labels || [])].some(hasSize);
  }

  // ---- the walk ----

  let stops = null; // where focus has been, in that order: element, or null for the page itself -> what was seen there
  let at; // where it is

  // The element with focus, in open shadow trees too, or null when the page itself has it.
  function focused() {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el === document.body || el === document.documentElement ? null : el;
  }

  // Wait until the element with focus has held still for three frames, at most half a second.
  const settle = () => new Promise((resolve) => {
    let last = null;
    let same = 0;
    let late = false;
    later(() => {
      late = true;
      resolve();
    }, SETTLE_MS);
    raf(function frame() {
      const el = focused();
      const { x, y, width, height } = el ? rectOf.call(el) : {};
      const now = [el, x, y, width, height];
      same = last && now.every((v, i) => v === last[i]) ? same + 1 : 1;
      last = now;
      if (same === STILL_FRAMES) resolve();
      else if (!late) raf(frame);
    });
  });

  // A selector for el, or for the element whose shadow tree it is in.
  function nameOf(el) {
    while (el.getRootNode() !== document && el.getRootNode().host) el = el.getRootNode().host;
    return cssPath(el);
  }

  function start() {
    if (document.readyState !== 'complete') return null;
    const sheet = new Sheet();
    sheet.replaceSync(AT_ONCE);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    stops = new Map();
    return true;
  }

  async function visit() {
    if (!stops) return null;
    await settle();
    const el = focused();
    // Still there: the next field of a date input, or a page with nothing to focus.
    if (el === at) return el === null;

    const left = stops.get(at);
    if (left && left.el) {
      left.times += 1;
      left.shown = left.shown || showedFocus(left, el);
    }
    const again = stops.has(el);
    if (!again) {
      stops.set(el, el
        ? { el, selector: nameOf(el), tag: el.localName, text: labelOf(el), ignore: ignoresOf(el), judged: isJudged(el), times: 0, shown: false, cover: null }
        : {});
    }
    if (el) {
      const stop = stops.get(el);
      const spots = isShown(el) ? spotsOf(el) : [];
      stop.seen = spots.length > 0;
      stop.looks = looksOf(el, stop.seen);
      const cover = coverOf(el, spots);
      if (cover && !(stop.cover && stop.cover.opaque)) stop.cover = { coveredBy: nameOf(cover.by), opaque: cover.opaque };
    }
    at = el;
    return again;
  }

  function results() {
    if (!stops) return null;
    const met = [...stops.values()].filter((stop) => stop.el);
    return {
      stops: met.length,
      obscured: met.filter((stop) => stop.cover).map(({ selector, tag, text, ignore, cover }) => ({ selector, tag, text, ignore, ...cover })),
      // Focus has to have left it both ways: a ring around a group stays while focus moves on within the group.
      noIndicator: met.filter((stop) => stop.judged && stop.times > 1 && !stop.shown)
        .map(({ selector, tag, text, ignore, seen }) => ({ selector, tag, text, ignore, seen })),
    };
  }

  Object.defineProperty(window, '__atelierKeyboard', {
    value: Object.freeze({ start, visit, results }),
    enumerable: false,
    writable: false,
    configurable: false,
  });
})();
