/*
 * atelier runtime-ux-audit init script, added after observers.js (it uses
 * window.__atelierCssPath and window.__atelierIgnores from there). It defines,
 * without running it, window.__atelierLayout, the page side of the two layout
 * probes:
 *
 *   start()     once the page has loaded: the other three are about this document
 *   overflow()  px of the page past its viewport, to tell when a resize has settled
 *   reflow()    what makes the page wider than its viewport (WCAG 1.4.10)
 *   spacing()   the boxes that cut text off once the WCAG 1.4.12 text spacing
 *               applies
 *
 * start() returns null in a document that is still loading, and the others in
 * one that it was not called in. Only spacing() changes anything: it measures,
 * adds a constructed stylesheet (a Content-Security-Policy that blocks style
 * elements does not block it), measures again and takes the sheet out. Content
 * inside shadow roots is not looked at. The global is non-enumerable.
 */
(() => {
  'use strict';
  if (Object.prototype.hasOwnProperty.call(window, '__atelierLayout')) return;

  // Captured before page code runs, so later monkey-patching cannot skew them.
  const cssPath = window.__atelierCssPath;
  const ignoresOf = window.__atelierIgnores;
  const gcs = window.getComputedStyle.bind(window);
  const raf = window.requestAnimationFrame.bind(window);
  const later = window.setTimeout.bind(window);
  const docQsa = Document.prototype.querySelectorAll;
  const rectOf = Element.prototype.getBoundingClientRect;
  const matchesSel = Element.prototype.matches;
  const closestSel = Element.prototype.closest;
  const checkVis = Element.prototype.checkVisibility;
  const textRectOf = Range.prototype.getBoundingClientRect;
  const Sheet = window.CSSStyleSheet;
  const range = document.createRange();

  const HTML_NS = 'http://www.w3.org/1999/xhtml';
  const MAX_LISTED = 200;
  const PAST = 1; // px past the edge that is still rounding
  const CUT = 2; // px of text outside its box that cuts no glyph
  // SC 1.4.10 exempts content that needs two dimensions.
  const TWO_DIMENSIONAL = 'table, img, picture, svg, canvas, video, iframe, object, embed';
  const FIELD = 'button, input, select, textarea';
  // The SC 1.4.12 values. A transition would still be on its way to them when the text is measured.
  const SPACING = '* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; transition: none !important } '
    + 'p { margin-bottom: 2em !important }';
  // Boxes that overflow and containment have no effect on.
  const NO_OVERFLOW = /^(inline|contents|none|table-(row|column|header-group|footer-group).*)$/;

  const scroller = () => document.scrollingElement || document.documentElement;
  const hides = (overflow) => overflow === 'hidden' || overflow === 'clip';
  const label = (s) => {
    const text = s.trim().slice(0, 200).replace(/\s+/g, ' ');
    return text.length > 60 ? text.slice(0, 57) + '...' : text;
  };

  // The element whose box holds what is in el: el, unless it has no box of its own.
  function boxOf(el) {
    while (el && gcs(el).display === 'contents') el = el.parentElement;
    return el;
  }

  // On screen as far as sighted people can tell: aria-hidden and inert content counts.
  const isDrawn = (el, r = rectOf.call(el)) => r.width > 0 && r.height > 0
    && checkVis.call(el, { opacityProperty: true, visibilityProperty: true });

  // The box that holds el and can clip or scroll it: the containing block of an
  // out-of-flow element (null when it is fixed to the screen), else the parent,
  // through the slot el is shown in. SVG elements have no offsetParent.
  function holderOf(el) {
    if (/^(absolute|fixed)$/.test(gcs(el).position) && 'offsetParent' in el) return el.offsetParent;
    return el.assignedSlot || el.parentElement || (el.parentNode && el.parentNode.host) || null;
  }

  function* textNodes() {
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) if (/\S/.test(walker.currentNode.data)) yield walker.currentNode;
  }

  function textRect(node) {
    range.selectNodeContents(node);
    return textRectOf.call(range);
  }

  let started = false;
  function start() {
    if (document.readyState !== 'complete') return null;
    started = true;
    return true;
  }

  // ---- reflow ----

  // The outermost boxes, and the text running out of boxes, that end past the
  // edge. past(rect) is how far, in px.
  function findOffenders(past, clientWidth) {
    const isPage = (el) => el === document.body || el === document.documentElement;
    // Content leaves the box, so what sticks out of it makes the page wider.
    // Layout and paint containment (content-visibility brings both) keep it in,
    // as overflow does; overflow on html and body goes to the viewport, which
    // widths() reads.
    const isOpen = (el) => {
      const cs = gcs(el);
      return isPage(el) || NO_OVERFLOW.test(cs.display)
        || (cs.overflowX === 'visible' && cs.contentVisibility === 'visible' && !/layout|paint|content|strict/.test(cs.contain));
    };
    // Every box from el up to the page is open, and none is fixed to the screen.
    const known = new Map();
    const widensPage = (el) => {
      if (isPage(el)) return true;
      if (!known.has(el)) {
        const holder = holderOf(el);
        known.set(el, Boolean(holder) && isOpen(holder) && widensPage(holder));
      }
      return known.get(el);
    };

    const offenders = [];
    const partOf = new Map(); // element past the edge -> the offender it is in
    const add = (el, r, text) => {
      const offender = { el, width: r.width, past: past(r), text, exempt: Boolean(closestSel.call(el, TWO_DIMENSIONAL)), wideChild: false, wideText: false };
      offenders.push(offender);
      partOf.set(el, offender);
      return offender;
    };
    for (const el of docQsa.call(document, 'html, body, body *')) {
      if (el.ownerSVGElement) continue; // an svg is one box
      const r = rectOf.call(el);
      if (past(r) <= PAST || !isDrawn(el, r) || !widensPage(el)) continue;
      const offender = partOf.get(boxOf(el.parentElement));
      if (!offender) add(el, r, false);
      else {
        partOf.set(el, offender);
        // An icon or anything else that fits the screen is past the edge only because of the box it is in.
        if (matchesSel.call(el, TWO_DIMENSIONAL)) offender.wideChild = offender.wideChild || r.width > clientWidth;
        else if (matchesSel.call(el, FIELD) && !closestSel.call(el, TWO_DIMENSIONAL)) offender.wideText = true;
      }
    }
    // A long word or preformatted text can leave a box that itself ends in time.
    for (const node of textNodes()) {
      const r = textRect(node);
      const el = boxOf(node.parentElement);
      if (past(r) <= PAST || !isDrawn(el) || !isOpen(el) || !widensPage(el)) continue;
      const offender = partOf.get(el) || add(el, r, true);
      if (offender.text && past(r) > offender.past) Object.assign(offender, { width: r.width, past: past(r) });
      if (!closestSel.call(el, TWO_DIMENSIONAL)) offender.wideText = true;
    }
    // A link around a wide image is as exempt as the image, but not a box in which plain text or a form field is past the edge too.
    for (const o of offenders) if (o.wideChild && !o.wideText) o.exempt = true;
    return offenders.sort((a, b) => a.exempt - b.exempt || b.past - a.past).slice(0, MAX_LISTED)
      .map((o) => ({ selector: cssPath(o.el), tag: o.el.localName, width: o.width, past: o.past, text: o.text, exempt: o.exempt, ignore: ignoresOf(o.el) }));
  }

  // How wide the page is laid out, and how wide its content makes it.
  function widths() {
    const root = document.documentElement;
    const body = document.body || root;
    const { clientWidth } = scroller();
    let { scrollWidth } = scroller();
    const rtl = gcs(body).direction === 'rtl';
    const clipped = hides(gcs(root).overflowX) || hides(gcs(body).overflowX);
    if (clipped) {
      // When both hide it, body cuts its content off and leaves the document nothing to scroll to.
      const r = rectOf.call(body);
      const x = window.scrollX;
      scrollWidth = Math.max(scrollWidth, body.scrollWidth + (rtl ? clientWidth - r.right - x : r.left + x));
    }
    return { clientWidth, scrollWidth, clipped, rtl };
  }

  function overflow() {
    if (!started) return null;
    const { clientWidth, scrollWidth } = widths();
    return scrollWidth - clientWidth;
  }

  function reflow() {
    if (!started) return null;
    const { clientWidth, scrollWidth, clipped, rtl } = widths();
    const vertical = gcs(document.body || document.documentElement).writingMode !== 'horizontal-tb';
    const past = (r) => {
      // Nothing scrolls to what ends above the top of the page, so it adds no width.
      if (r.width === 0 || r.bottom + window.scrollY <= 0) return 0;
      return rtl ? -(r.left + window.scrollX) : r.right + window.scrollX - clientWidth;
    };
    const offenders = vertical || scrollWidth <= clientWidth + PAST ? [] : findOffenders(past, clientWidth);
    return { clientWidth, scrollWidth, vertical, clipped, offenders };
  }

  // ---- text spacing ----

  // Where a box cuts its content off: the edge of its padding, on screen (a transform can scale it).
  function clipEdge({ el, screen }) {
    if (screen) return { left: 0, right: scroller().clientWidth, top: 0, bottom: 0 }; // cuts sideways only
    const r = rectOf.call(el);
    const sx = r.width / el.offsetWidth || 1;
    const sy = r.height / el.offsetHeight || 1;
    const left = r.left + el.clientLeft * sx;
    const top = r.top + el.clientTop * sy;
    return { left, right: left + el.clientWidth * sx, top, bottom: top + el.clientHeight * sy };
  }

  // The innermost box in the chain that the text ends outside of, and how far on each axis.
  function cutBy(node, chain, edges) {
    const t = textRect(node);
    if (t.width === 0) return null;
    for (let box = chain; box; box = box.up) {
      if (!edges.has(box)) edges.set(box, clipEdge(box));
      const e = edges.get(box);
      const dx = box.x ? Math.max(e.left - t.left, t.right - e.right) : 0;
      const dy = box.y ? Math.max(e.top - t.top, t.bottom - e.bottom) : 0;
      if (dx > CUT || dy > CUT) return { el: box.el, dx, dy };
    }
    return null;
  }

  // Bounded, as a page that is not painted runs no frames.
  const twoFrames = () => new Promise((resolve) => {
    later(resolve, 1000);
    raf(() => raf(resolve));
  });

  async function spacing() {
    if (!started) return null;
    // Overflow set on body goes to the viewport while html keeps the default.
    const root = document.documentElement;
    const screenBox = gcs(root).overflow === 'visible' ? document.body : root;
    // The boxes that can cut text in el off, from the inside out: { el, x, y, up } or null.
    const chains = new Map();
    const chainOf = (el) => {
      if (!el) return null;
      if (!chains.has(el)) {
        const cs = gcs(el);
        const applies = el.namespaceURI === HTML_NS && !NO_OVERFLOW.test(cs.display);
        const x = applies && hides(cs.overflowX);
        const y = applies && hides(cs.overflowY);
        const screen = el === screenBox;
        // What leaves a box that scrolls can be scrolled to, so nothing further out cuts it off.
        const scrolls = applies && /auto|scroll/.test(cs.overflow);
        const up = screen || scrolls ? null : chainOf(holderOf(el));
        if (screen) chains.set(el, x ? { el, x, y: false, up, screen } : null);
        else chains.set(el, x || y ? { el, x, y, up, screen } : up);
      }
      return chains.get(el);
    };

    const inside = [];
    const cutting = new Set(); // boxes that cut some text off without the spacing
    let edges = new Map();
    for (const node of textNodes()) {
      const el = boxOf(node.parentElement);
      const chain = el.namespaceURI === HTML_NS ? chainOf(el) : null;
      if (!chain || !isDrawn(el)) continue;
      const cut = cutBy(node, chain, edges);
      if (cut) cutting.add(cut.el);
      else inside.push({ node, chain });
    }
    if (inside.length === 0) return { clipped: [] };

    const found = new Map();
    const sheet = new Sheet();
    sheet.replaceSync(SPACING);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    try {
      await twoFrames();
      edges = new Map();
      for (const { node, chain } of inside) {
        const cut = cutBy(node, chain, edges);
        if (!cut) continue;
        const cs = gcs(cut.el);
        const shortened = cut.dx > CUT ? cut.dy <= CUT && cs.textOverflow !== 'clip' : cs.webkitLineClamp !== 'none';
        // A box in a shadow root has no selector of its own.
        const el = cut.el.getRootNode() === document ? cut.el : node.parentElement;
        const box = found.get(el) || { el, text: node.data, cut: 0, shortened: true, cutBefore: cutting.has(cut.el) };
        box.cut = Math.max(box.cut, cut.dx, cut.dy);
        box.shortened = box.shortened && shortened;
        found.set(el, box);
      }
    } finally {
      document.adoptedStyleSheets = [...document.adoptedStyleSheets].filter((s) => s !== sheet);
    }
    const unsure = (box) => box.shortened || box.cutBefore;
    return {
      clipped: [...found.values()].sort((a, b) => unsure(a) - unsure(b)).slice(0, MAX_LISTED)
        .map(({ el, text, ...box }) => ({ ...box, selector: cssPath(el), tag: el.localName, text: label(text), ignore: ignoresOf(el) })),
    };
  }

  Object.defineProperty(window, '__atelierLayout', {
    value: Object.freeze({ start, overflow, reflow, spacing }),
    enumerable: false,
    writable: false,
    configurable: false,
  });
})();
