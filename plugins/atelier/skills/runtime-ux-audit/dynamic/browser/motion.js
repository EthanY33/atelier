/*
 * atelier runtime-ux-audit init script, added only for the load of the
 * reduced-motion probe (it uses window.__atelierCssPath and
 * window.__atelierIgnores from observers.js). From the start of the document on
 * it looks, after each frame, at document.getAnimations(), which lists CSS
 * animations, CSS transitions and element.animate(), and keeps those that move
 * something. It defines window.__atelierMotion for the Node side:
 *
 *   start()    once the page has loaded: the other two are about this document
 *   scroll()   one screen further down, and time for what appears there to
 *              start; false at the end of the page
 *   results()  what has moved, and the first error of a look at an animation
 *
 * start() returns null in a document that is still loading, and the other two
 * in one that it was not called in.
 * Only scroll() changes anything on the page. What a script draws frame by
 * frame is not seen, nor what is inside a frame or a shadow root. The global
 * is non-enumerable.
 */
(() => {
  'use strict';
  if (window !== window.top || Object.prototype.hasOwnProperty.call(window, '__atelierMotion')) return;

  // Captured before page code runs, so later monkey-patching cannot skew them.
  const cssPath = window.__atelierCssPath;
  const ignoresOf = window.__atelierIgnores;
  const gcs = window.getComputedStyle.bind(window);
  const raf = window.requestAnimationFrame.bind(window);
  const later = window.setTimeout.bind(window);
  const scrollBy = window.scrollBy.bind(window);
  const listAnimations = document.getAnimations.bind(document);
  const docQsa = Document.prototype.querySelectorAll;
  const closestSel = Element.prototype.closest;
  const checkVis = Element.prototype.checkVisibility;
  const rectOf = Element.prototype.getBoundingClientRect;
  const { CSSAnimation, CSSTransition, DocumentTimeline } = window;

  const MAX_FOUND = 1000;
  const SCREEN_MS = 150; // for what has come into view to start
  const MAX_WAIT_MS = 1000;
  const SHORT_MS = 100; // too short to be seen as motion; many pages cut their animations down to 0.01ms
  const SPINNER_PX = 64;
  const BUSY = '[role="progressbar" i], [aria-busy="true" i]';
  const MOVING = /^(transform|translate|scale|rotate|offsetDistance)$|^(margin|top|right|bottom|left|inset)/;
  // One function of a transform, with a calc() in it or not.
  const FUNCTION = /([a-z\d]+)\(((?:[^()]|\([^()]*\))*)\)\s*/gi;
  const TURN = /rotate[a-z\d]*\([^()]*\)\s*/gi;

  // ---- what an animation does ----

  // translateY(0px), scale(1), rotate(0deg) and the identity matrix do nothing.
  function doesNothing(name, args) {
    const numbers = args.split(/[\s,]+/).map(parseFloat);
    if (name === 'matrix') return numbers.join() === '1,0,0,1,0,0';
    if (/^rotate/.test(name)) return numbers[numbers.length - 1] === 0;
    return /^(translate|skew|scale)/.test(name) && numbers.every((n) => n === (/^scale/.test(name) ? 1 : 0));
  }

  // The values a property goes through, as text. Functions that do nothing are left out, so translateY(0px) is the same as none.
  function valuesOf(frames, property, style) {
    const given = frames.filter((frame) => property in frame);
    const values = given.map((frame) => frame[property]);
    // element.animate() may leave out where it starts or ends: there the element has the value it has anyway.
    if (given[0].computedOffset !== 0 || given[given.length - 1].computedOffset !== 1) values.push(style[property]);
    return values.map((value) => {
      if (value === 'none') return '';
      const text = /^(translate|scale|rotate)$/.test(property) ? `${property}(${value})` : value;
      return text.replace(FUNCTION, (all, name, args) => (doesNothing(name, args) ? '' : all)).trim();
    });
  }

  const allSame = (values) => values.every((value) => value === values[0]);

  // Only turns, and on the spot: with a translate after the rotate it goes around in a circle.
  const turnsOnTheSpot = (values) => allSame(values.map((value) => value.replace(TURN, '').trim()))
    && !values.some((value) => /rotate.*translate/.test(value));

  // Whether it fades its element, the properties it moves the element with, and whether they only turn it.
  function study({ effect }) {
    const frames = effect.getKeyframes();
    const style = gcs(effect.target, effect.pseudoElement);
    const changes = new Map();
    for (const property of new Set(frames.flatMap((frame) => Object.keys(frame)))) {
      if (property !== 'opacity' && !MOVING.test(property)) continue;
      const values = valuesOf(frames, property, style);
      if (!allSame(values)) changes.set(property, values);
    }
    const fades = changes.delete('opacity');
    const { duration } = effect.getComputedTiming();
    if (!(duration > SHORT_MS && duration < Infinity)) changes.clear();
    return { fades, moves: [...changes.keys()], turns: [...changes.values()].every(turnsOnTheSpot) };
  }

  // ---- the element it runs on ----

  // Shown, or on its way in: what a page reveals starts at opacity 0. A closed drawer waits beside the screen.
  function isSeen(el, pseudo, fading) {
    if (!checkVis.call(el) || gcs(el, pseudo).visibility !== 'visible') return false;
    const { left, right } = rectOf.call(el);
    if (right < 0 || left > window.innerWidth) return false;
    const isClear = (x, part) => gcs(x, part).opacity === '0' && !fading.has(x);
    for (let x = el; x; x = x.parentElement) if (isClear(x)) return false;
    return !isClear(el, pseudo);
  }

  // Width and height without any transform. The client rect grows while a box turns.
  function sizeOf(el, pseudo) {
    if (pseudo) {
      const { width, height } = gcs(el, pseudo);
      return [parseFloat(width), parseFloat(height)];
    }
    if (!el.ownerSVGElement) return [el.clientWidth, el.clientHeight];
    // A gradient, a pattern or a filter has no size of its own.
    const matrix = el.getBBox && el.getScreenCTM();
    if (!matrix) return [0, 0];
    const { width, height } = el.getBBox();
    const { a, b, c, d } = matrix;
    const scale = Math.sqrt(Math.abs(a * d - b * c));
    return [width * scale, height * scale];
  }

  const isSpinner = (el, pseudo) => closestSel.call(el, BUSY) !== null || sizeOf(el, pseudo).every((px) => px <= SPINNER_PX);

  // ---- the looks ----

  const known = new WeakMap(); // animation -> what it does
  const found = new Map(); // selector, pseudo-element, kind and name -> what is reported
  let started = false;
  let failure = null; // the first one

  // An animation that cannot be looked at must not hide the others.
  function attempt(work) {
    try {
      return work();
    } catch (error) {
      failure = failure || error;
      return null;
    }
  }

  function keep(animation, moves) {
    const { target, pseudoElement } = animation.effect;
    const { duration, iterations } = animation.effect.getComputedTiming();
    const selector = cssPath(target);
    let kind = 'script';
    let name = moves.map((property) => property.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)).join(', ');
    if (animation instanceof CSSAnimation) [kind, name] = ['animation', animation.animationName];
    else if (animation instanceof CSSTransition) [kind, name] = ['transition', animation.transitionProperty];
    const key = [selector, pseudoElement, kind, name].join('\n');
    if (!found.has(key)) found.set(key, { el: target, selector, pseudoElement, kind, name, duration, infinite: iterations === Infinity, ignore: ignoresOf(target) });
  }

  function look() {
    if (found.size >= MAX_FOUND) return;
    // One that is paused or follows the scroll position does not move by itself.
    const running = listAnimations().filter((a) => a.playState === 'running' && a.timeline instanceof DocumentTimeline);
    for (const animation of running) if (!known.has(animation)) known.set(animation, attempt(() => study(animation)) || { moves: [] });
    const fading = new Set(running.filter((a) => known.get(a).fades).map((a) => a.effect.target));
    for (const animation of running) {
      const facts = known.get(animation);
      const { target, pseudoElement } = animation.effect;
      attempt(() => {
        // One that cannot be seen yet is looked at again after the next frame.
        if (facts.moves.length === 0 || !isSeen(target, pseudoElement, fading)) return;
        if (!facts.turns || !isSpinner(target, pseudoElement)) keep(animation, facts.moves);
        facts.moves = [];
      });
    }
  }

  raf(function frame() {
    raf(frame);
    // Not in the frame itself: listing the animations brings the styles up to date, which could
    // start a transition halfway through what a page script is changing.
    later(() => attempt(look), 0);
  });

  // ---- the Node side ----

  function start() {
    if (document.readyState !== 'complete') return null;
    started = true;
    return true;
  }

  async function scroll() {
    if (!started) return null;
    const from = window.scrollY;
    scrollBy({ top: window.innerHeight, behavior: 'instant' });
    if (window.scrollY <= from) return false;
    // Two more frames, as they can be late: one to tell the page what is in view, one to start what it changes then.
    await new Promise((resolve) => {
      later(() => raf(() => raf(() => later(resolve, 0))), SCREEN_MS);
      later(resolve, MAX_WAIT_MS);
    });
    return true;
  }

  function results() {
    if (!started) return null;
    const order = new Map([...docQsa.call(document, '*')].map((el, i) => [el, i]));
    // Endless ones first, then as in the document. An element that is gone by now comes last.
    const placeOf = ({ el }) => order.get(el) ?? order.size;
    return {
      failure: failure && String(failure.message),
      animations: [...found.values()].sort((a, b) => b.infinite - a.infinite || placeOf(a) - placeOf(b)).map(({ el, ...rest }) => rest),
    };
  }

  Object.defineProperty(window, '__atelierMotion', {
    value: Object.freeze({ start, scroll, results }),
    enumerable: false,
    writable: false,
    configurable: false,
  });
})();
